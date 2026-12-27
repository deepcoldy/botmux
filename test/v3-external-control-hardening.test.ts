/**
 * Hardening regression suite for v3 external-control.ts:
 *   1. settleInstallIntentLocked: handedToHuman & session/instance ownership enforcement
 *   2. reassignNode: placement-conflict check before stopping open turn, and lock-held
 *      reload of effective DAG + bot snapshots for same-bot and placement-conflict checks
 *   3. Time bounds, non-empty sessionId validation, and lock-held DAG refresh in
 *      recordExternalAccepted / appendAcceptedLocked / recordExternalStalled
 *   4. Lock-held DAG contract re-judging in ingestExternalSubmission and
 *      stageExternalSubmissionForInstall, plus per-stageTag cleanup in finally
 *   5. Malformed manifest defensive handling, `..notes.md` path boundary, unsafe
 *      declared output paths, and O_NOFOLLOW + fstat(fd) host-file reading
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const hooks = vi.hoisted(() => ({
  beforeNextLock: undefined as undefined | (() => void),
  crashOnNextSucceeded: false,
}));

vi.mock('../src/workflows/v3/journal.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/workflows/v3/journal.js')>();
  const withJournalMutationSync: typeof actual.withJournalMutationSync = (journalPath, fn) => {
    const hook = hooks.beforeNextLock;
    hooks.beforeNextLock = undefined;
    hook?.();
    return actual.withJournalMutationSync(journalPath, (mutation) =>
      fn({
        get events() {
          return mutation.events;
        },
        append(event, options) {
          if (hooks.crashOnNextSucceeded && event.type === 'nodeSucceeded') {
            hooks.crashOnNextSucceeded = false;
            throw new Error('simulated crash after install');
          }
          return mutation.append(event, options);
        },
      }),
    );
  };
  return { ...actual, withJournalMutationSync };
});

import { validateDag, type V3Dag } from '../src/workflows/v3/dag.js';
import { v3RevisionDigest, v3RevisionFilePaths } from '../src/workflows/v3/dag-revision.js';
import { appendEvent, readJournal } from '../src/workflows/v3/journal.js';
import { artifactRef, makeAdHocRunEnvelope, publishRunEnvelopeOnce } from '../src/workflows/v3/run-envelope.js';
import { applyV3RunEdit } from '../src/workflows/v3/run-edit.js';
import {
  V3_SUBMISSION_INTENT_FILE,
  appendAcceptedLocked,
  ingestExternalSubmission,
  reassignNode,
  recordExternalAccepted,
  recordExternalStalled,
  settleExternalInstallIntent,
  stageExternalSubmissionForInstall,
} from '../src/workflows/v3/external-control.js';
import {
  BotRun,
  FakeExecutor,
  T0,
  TIMEOUT_SEC,
  cleanupBotRuns,
  reportDag,
  reportFiles,
  trackTempDir,
} from './helpers/v3-external-harness.js';

const OWNER = 'ou_owner';
const MAIN = 'cli_main';

afterEach(async () => {
  hooks.beforeNextLock = undefined;
  hooks.crashOnNextSucceeded = false;
  await cleanupBotRuns();
});

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function appendVerifiedRevision(
  runDir: string,
  journalPath: string,
  opts: {
    revision: number;
    dag: Record<string, unknown>;
    bots?: Record<string, { larkAppId: string; cliId: string; workingDir: string }>;
    touched: string[];
  },
): void {
  const paths = v3RevisionFilePaths(runDir, opts.revision);
  mkdirSync(dirname(paths.dag), { recursive: true });
  const dagBytes = `${JSON.stringify(opts.dag, null, 2)}\n`;
  const patchBytes = `${JSON.stringify({ ops: [] }, null, 2)}\n`;
  writeFileSync(paths.dag, dagBytes);
  writeFileSync(paths.patch, patchBytes);
  let botsSha256: string | undefined;
  if (opts.bots) {
    const botsBytes = `${JSON.stringify(opts.bots, null, 2)}\n`;
    writeFileSync(paths.bots, botsBytes);
    botsSha256 = v3RevisionDigest(botsBytes);
  }
  appendEvent(journalPath, {
    type: 'dagRevised',
    revision: opts.revision,
    baseRevision: opts.revision - 1,
    sha256: v3RevisionDigest(dagBytes),
    patchSha256: v3RevisionDigest(patchBytes),
    ...(botsSha256 ? { botsSha256 } : {}),
    summary: 'test revision',
    by: OWNER,
    touched: opts.touched,
  });
}

function seedEditableBotRun(
  runId: string,
  nodes: unknown[],
  extraSnapshots: Record<string, { larkAppId: string; cliId: string; workingDir: string }> = {},
): { base: string; runDir: string; journalPath: string; dag: V3Dag } {
  const base = trackTempDir(mkdtempSync(join(tmpdir(), `v3-extctrl-${runId}-`)));
  const runDir = join(base, runId);
  mkdirSync(runDir, { recursive: true });
  const rawDag = { schemaVersion: 2, runId, nodes };
  const dag = validateDag(rawDag);
  writeJson(join(runDir, 'dag.json'), rawDag);
  writeJson(join(runDir, 'spec.json'), {
    schemaVersion: 1,
    runId,
    title: 'hardening',
    requirement: 'verify external control invariants',
    nodes: [{ sketchId: 'n1', goal: 'g', input_needs: [], expected_outputs: ['out.md'], acceptance: 'ok', risk_gate: false, unknowns: [] }],
  });
  writeJson(join(runDir, 'bots.snapshot.json'), {
    '': { larkAppId: MAIN, cliId: 'claude-code', workingDir: '/tmp' },
    cli_a: { larkAppId: 'cli_a', cliId: 'claude-code', workingDir: '/tmp' },
    cli_b: { larkAppId: 'cli_b', cliId: 'claude-code', workingDir: '/tmp' },
    ...extraSnapshots,
  });
  publishRunEnvelopeOnce(runDir, makeAdHocRunEnvelope({
    runId,
    createdAt: '2026-11-05T00:00:00.000Z',
    authorizedAt: '2026-11-05T00:01:00.000Z',
    authorizedByOpenId: OWNER,
    chatBinding: {
      larkAppId: MAIN,
      chatId: 'oc_group',
      chatType: 'group',
      rootMessageId: 'om_root',
      ownerOpenId: OWNER,
      sessionId: 'sess-main',
    },
    artifacts: {
      dag: artifactRef(runDir, 'dag.json'),
      spec: artifactRef(runDir, 'spec.json'),
      botSnapshots: artifactRef(runDir, 'bots.snapshot.json'),
    },
    nodeExecutor: 'bot',
  }));
  const journalPath = join(runDir, 'journal.ndjson');
  appendEvent(journalPath, { type: 'runStarted', runId, nodeExecutor: 'bot' });
  return { base, runDir, journalPath, dag };
}

function dispatchPreparedSent(
  journalPath: string,
  opts: {
    nodeId: string;
    instanceId?: string;
    attemptId?: string;
    targetLarkAppId?: string;
    placement?: 'topic' | 'main';
    sentAt?: number;
  },
): { attemptId: string; instanceId: string } {
  const instanceId = opts.instanceId ?? `${opts.nodeId}#001`;
  const attemptId = opts.attemptId ?? `${instanceId}/attempts/001`;
  const sentAt = opts.sentAt ?? T0;
  appendEvent(journalPath, {
    type: 'nodeDispatched',
    nodeId: opts.nodeId,
    instanceId,
    attemptId,
    nodeExecutor: 'bot',
  });
  appendEvent(journalPath, {
    type: 'nodeHandoffPrepared',
    nodeId: opts.nodeId,
    instanceId,
    attemptId,
    targetLarkAppId: opts.targetLarkAppId ?? 'cli_a',
    placement: opts.placement ?? 'topic',
    revision: 1,
    idempotency: { handoff: `h-${attemptId}`, card: `c-${attemptId}` },
    preparedAt: sentAt,
  });
  appendEvent(journalPath, {
    type: 'nodeHandoffSent',
    nodeId: opts.nodeId,
    instanceId,
    attemptId,
    handoffMessageId: `om_${attemptId}`,
    sentAt,
    acceptDeadlineAt: sentAt + 20_000,
  });
  return { attemptId, instanceId };
}

// ─── 1. settleInstallIntentLocked: handedToHuman & session/instance auth ───

describe('1. settleInstallIntentLocked enforces handedToHuman and session/instance ownership', () => {
  it('persists sessionId & instanceId in intent and discards a staged submission once nodeHandedToHuman is recorded', async () => {
    const run = new BotRun(reportDag('settle-handed'));
    await run.drive(new FakeExecutor());
    const open = run.openAttempt('write');
    run.accept(open.attemptId, 'sess-owner');

    const staged = await stageExternalSubmissionForInstall(
      run.runDir,
      {
        attemptId: open.attemptId,
        ...(open.instanceId ? { instanceId: open.instanceId } : {}),
        sessionId: 'sess-owner',
        ...reportFiles('staged product'),
        summary: 'done',
      },
      run.ctx(),
    );
    expect(staged).toEqual({ ok: true, kind: 'staged' });

    const intentPath = join(run.runDir, open.attemptId, V3_SUBMISSION_INTENT_FILE);
    const savedIntent = JSON.parse(readFileSync(intentPath, 'utf-8')) as Record<string, unknown>;
    expect(savedIntent.sessionId).toBe('sess-owner');
    if (open.instanceId) expect(savedIntent.instanceId).toBe(open.instanceId);

    // Durable hand-over recorded before recovery settles the staged install.
    appendEvent(run.journalPath, {
      type: 'nodeHandedToHuman',
      nodeId: 'write',
      ...(open.instanceId ? { instanceId: open.instanceId } : {}),
      attemptId: open.attemptId,
      reason: 'escalated to human',
      by: 'main_bot',
    });

    const settled = settleExternalInstallIntent(run.runDir, run.dag, open.attemptId);
    expect(settled).toEqual({ kind: 'discarded' });
    expect(run.of('nodeSucceeded')).toEqual([]);
    expect(existsSync(intentPath)).toBe(false);
    expect(existsSync(join(run.runDir, open.attemptId, 'submissions'))).toBe(false);
  });

  it('discards even a legacy v1 intent (without sessionId/instanceId) when nodeHandedToHuman is recorded', async () => {
    const run = new BotRun(reportDag('settle-legacy-handed'));
    await run.drive(new FakeExecutor());
    const open = run.openAttempt('write');
    run.accept(open.attemptId, 'sess-owner');

    await stageExternalSubmissionForInstall(
      run.runDir,
      { attemptId: open.attemptId, sessionId: 'sess-owner', ...reportFiles('legacy product'), summary: 'done' },
      run.ctx(),
    );

    // Rewrite intent to legacy v1 format (no sessionId / instanceId).
    const intentPath = join(run.runDir, open.attemptId, V3_SUBMISSION_INTENT_FILE);
    const parsed = JSON.parse(readFileSync(intentPath, 'utf-8')) as { schemaVersion: 1; attemptId: string; stageTag: string };
    writeFileSync(intentPath, `${JSON.stringify({
      schemaVersion: parsed.schemaVersion,
      attemptId: parsed.attemptId,
      stageTag: parsed.stageTag,
    })}\n`);

    appendEvent(run.journalPath, {
      type: 'nodeHandedToHuman',
      nodeId: 'write',
      ...(open.instanceId ? { instanceId: open.instanceId } : {}),
      attemptId: open.attemptId,
      reason: 'human takeover',
      by: 'main_bot',
    });

    const settled = settleExternalInstallIntent(run.runDir, run.dag, open.attemptId);
    expect(settled).toEqual({ kind: 'discarded' });
    expect(run.of('nodeSucceeded')).toEqual([]);
    expect(existsSync(intentPath)).toBe(false);
  });

  it('remains backwards compatible with a valid legacy v1 intent when the attempt is open and not handed to human', async () => {
    const run = new BotRun(reportDag('settle-legacy-ok'));
    await run.drive(new FakeExecutor());
    const open = run.openAttempt('write');
    run.accept(open.attemptId, 'sess-owner');

    await stageExternalSubmissionForInstall(
      run.runDir,
      { attemptId: open.attemptId, sessionId: 'sess-owner', ...reportFiles('legacy ok'), summary: 'done' },
      run.ctx(),
    );

    const intentPath = join(run.runDir, open.attemptId, V3_SUBMISSION_INTENT_FILE);
    const parsed = JSON.parse(readFileSync(intentPath, 'utf-8')) as { schemaVersion: 1; attemptId: string; stageTag: string };
    writeFileSync(intentPath, `${JSON.stringify({
      schemaVersion: 1,
      attemptId: parsed.attemptId,
      stageTag: parsed.stageTag,
    })}\n`);

    const settled = settleExternalInstallIntent(run.runDir, run.dag, open.attemptId);
    expect(settled).toMatchObject({ kind: 'committed', outcome: { ok: true, kind: 'succeeded' } });
    expect(run.of('nodeSucceeded')).toHaveLength(1);
  });

  it('discards a staged submission whose sessionId does not match the session that later accepted the attempt', async () => {
    const run = new BotRun(reportDag('settle-cross-session'));
    await run.drive(new FakeExecutor());
    const open = run.openAttempt('write');

    // Staged before acceptance with sessionId = null (or another session).
    const staged = await stageExternalSubmissionForInstall(
      run.runDir,
      { attemptId: open.attemptId, sessionId: 'sess-rogue', ...reportFiles('rogue bytes'), summary: 'done' },
      run.ctx(),
    );
    expect(staged).toEqual({ ok: true, kind: 'staged' });

    // Legitimate session accepts the attempt before recovery runs.
    expect(run.accept(open.attemptId, 'sess-legit')).toMatchObject({ ok: true });

    const settled = settleExternalInstallIntent(run.runDir, run.dag, open.attemptId);
    expect(settled).toEqual({ kind: 'discarded' });
    expect(run.of('nodeSucceeded')).toEqual([]);
    expect(existsSync(join(run.runDir, open.attemptId, 'work'))).toBe(false);
  });

  it('discards an intent with a mismatched instanceId or invalid sessionId/instanceId field types', async () => {
    const run = new BotRun(reportDag('settle-bad-intent-fields'));
    await run.drive(new FakeExecutor());
    const open = run.openAttempt('write');
    run.accept(open.attemptId, 'sess-1');

    // Case A: mismatched instanceId
    await stageExternalSubmissionForInstall(
      run.runDir,
      { attemptId: open.attemptId, sessionId: 'sess-1', ...reportFiles('v1'), summary: 'done' },
      run.ctx(),
    );
    const intentPath = join(run.runDir, open.attemptId, V3_SUBMISSION_INTENT_FILE);
    const raw = JSON.parse(readFileSync(intentPath, 'utf-8')) as Record<string, unknown>;
    writeFileSync(intentPath, `${JSON.stringify({ ...raw, instanceId: 'wrong#999' })}\n`);
    expect(settleExternalInstallIntent(run.runDir, run.dag, open.attemptId)).toEqual({ kind: 'discarded' });
    expect(run.of('nodeSucceeded')).toEqual([]);

    // Case B: non-string sessionId (corrupt intent)
    await stageExternalSubmissionForInstall(
      run.runDir,
      { attemptId: open.attemptId, sessionId: 'sess-1', ...reportFiles('v2'), summary: 'done' },
      run.ctx(),
    );
    const raw2 = JSON.parse(readFileSync(intentPath, 'utf-8')) as Record<string, unknown>;
    writeFileSync(intentPath, `${JSON.stringify({ ...raw2, sessionId: 12345 })}\n`);
    expect(settleExternalInstallIntent(run.runDir, run.dag, open.attemptId)).toEqual({ kind: 'discarded' });
    expect(existsSync(intentPath)).toBe(false);
    expect(run.of('nodeSucceeded')).toEqual([]);
  });
});

// ─── 2. reassignNode: pre-stop conflict check & lock-held snapshot/DAG reload ───

describe('2. reassignNode prevents stop-before-conflict and reloads effective DAG/snapshots under lock', () => {
  it('rejects a main-topic placement conflict BEFORE calling stopExternalAttempt on an open attempt', async () => {
    const { runDir, journalPath } = seedEditableBotRun('reassign-prestop', [
      { id: 'a', type: 'goal', goal: 'a', bot: 'cli_a', placement: 'main', depends: [], inputs: [] },
      { id: 'b', type: 'goal', goal: 'b', bot: 'cli_b', placement: 'main', depends: [], inputs: [] },
    ]);
    dispatchPreparedSent(journalPath, { nodeId: 'b', targetLarkAppId: 'cli_b', placement: 'main' });

    const executor = new FakeExecutor();
    const outcome = await reassignNode(
      runDir,
      { nodeId: 'b', toLarkAppId: 'cli_a', by: OWNER },
      { executor, nodeExecutor: 'bot' },
    );

    expect(outcome).toMatchObject({
      kind: 'rejected',
      reason: 'placement-conflict',
      detail: expect.stringMatching(/落点硬规则 1/),
    });
    expect(executor.stops).toEqual([]);
    expect(readJournal(journalPath).some((e) => e.type === 'nodeReassigned')).toBe(false);
  });

  it('reloads effective botSnapshots inside the journal lock to catch a placement conflict introduced via a newly added bot alias', async () => {
    const { base, runDir, journalPath } = seedEditableBotRun('reassign-lock-snap', [
      { id: 'b', type: 'goal', goal: 'b', bot: 'cli_a', placement: 'main', depends: [], inputs: [] },
    ]);
    dispatchPreparedSent(journalPath, { nodeId: 'b', targetLarkAppId: 'cli_a', placement: 'main' });

    const executor = new FakeExecutor();
    // During stopExternalAttempt (after pre-check, before journal lock), a runtime
    // edit adds a concurrent main-topic node `c` assigned to a brand-new bot
    // selector `alias_b` whose snapshot resolves to larkAppId `cli_b`.
    executor.onStop = async () => {
      const edit = applyV3RunEdit({
        baseDir: base,
        runId: 'reassign-lock-snap',
        baseRevision: 1,
        patch: {
          ops: [
            {
              op: 'addNode',
              node: { id: 'c', type: 'goal', goal: 'c', bot: 'alias_b', placement: 'main', depends: [], inputs: [] },
            },
          ],
        },
        caller: { openId: OWNER, origin: 'human' },
        mainTopic: { available: true },
        resolveNewBotSnapshot: (selector) => {
          if (selector !== 'alias_b') throw new Error(`unexpected selector ${selector}`);
          return { larkAppId: 'cli_b', cliId: 'claude-code', workingDir: '/tmp' };
        },
      });
      expect(edit).toMatchObject({ kind: 'applied' });
    };

    const outcome = await reassignNode(
      runDir,
      { nodeId: 'b', toLarkAppId: 'cli_b', by: OWNER },
      { executor, nodeExecutor: 'bot' },
    );

    expect(executor.stops).toHaveLength(1);
    expect(outcome).toMatchObject({
      kind: 'rejected',
      reason: 'placement-conflict',
      detail: expect.stringMatching(/落点硬规则 1/),
    });
    expect(readJournal(journalPath).some((e) => e.type === 'nodeReassigned')).toBe(false);
  });

  it('reloads effective DAG and botSnapshots inside the journal lock and rejects same-bot after a concurrent revision moves the node', async () => {
    const { runDir, journalPath } = seedEditableBotRun('reassign-lock-samebot', [
      { id: 'first', type: 'goal', goal: 'first', bot: 'cli_a', depends: [], inputs: [] },
      { id: 'idle', type: 'goal', goal: 'idle', bot: 'cli_a', depends: ['first'], inputs: [] },
    ]);
    dispatchPreparedSent(journalPath, { nodeId: 'first', targetLarkAppId: 'cli_a' });

    // Right before reassignNode enters the journal lock, a verified DAG revision
    // adds selector `alias_b` (-> cli_b) and updates `idle.bot` to `alias_b`
    // without any `nodeReassigned` assignment override in the journal.
    hooks.beforeNextLock = () => {
      appendVerifiedRevision(runDir, journalPath, {
        revision: 2,
        dag: {
          schemaVersion: 2,
          runId: 'reassign-lock-samebot',
          nodes: [
            { id: 'first', type: 'goal', goal: 'first', bot: 'cli_a', depends: [], inputs: [] },
            { id: 'idle', type: 'goal', goal: 'idle', bot: 'alias_b', depends: ['first'], inputs: [] },
          ],
        },
        bots: {
          alias_b: { larkAppId: 'cli_b', cliId: 'claude-code', workingDir: '/tmp' },
        },
        touched: ['idle'],
      });
    };

    const outcome = await reassignNode(
      runDir,
      { nodeId: 'idle', toLarkAppId: 'cli_b', by: OWNER },
      { executor: new FakeExecutor(), nodeExecutor: 'bot' },
    );

    expect(hooks.beforeNextLock).toBeUndefined();
    expect(outcome).toEqual({ kind: 'rejected', reason: 'same-bot' });
    expect(readJournal(journalPath).some((e) => e.type === 'nodeReassigned')).toBe(false);
  });
});

// ─── 3. Time bounds, empty sessionId, and lock-held DAG refresh ───

describe('3. Time bounds, empty sessionId validation, and lock-held DAG refresh', () => {
  it('rejects empty and whitespace-only sessionId in recordExternalAccepted / appendAcceptedLocked', async () => {
    const run = new BotRun(reportDag('accept-empty-session'));
    await run.drive(new FakeExecutor());
    const attemptId = run.openAttempt('write').attemptId;

    for (const badSessionId of ['', '   ', '\t\n']) {
      expect(recordExternalAccepted(run.runDir, { attemptId, sessionId: badSessionId }, run.ctx()))
        .toEqual({ ok: false, reason: 'session-mismatch' });
    }
    expect(run.of('nodeHandoffAccepted')).toEqual([]);

    // Valid session still succeeds afterwards.
    expect(recordExternalAccepted(run.runDir, { attemptId, sessionId: 'sess-valid' }, run.ctx()))
      .toMatchObject({ ok: true, alreadyAccepted: false });
  });

  it('guards non-finite input.acceptedAt and attempt.acceptedAt by falling back to now', async () => {
    for (const [label, badTs] of [
      ['nan', Number.NaN],
      ['pos-inf', Number.POSITIVE_INFINITY],
      ['neg-inf', Number.NEGATIVE_INFINITY],
    ] as const) {
      const run = new BotRun(reportDag(`accept-nonfinite-${label}`));
      await run.drive(new FakeExecutor());
      const attemptId = run.openAttempt('write').attemptId;

      const res = recordExternalAccepted(
        run.runDir,
        { attemptId, sessionId: 'sess-1', acceptedAt: badTs },
        run.ctx(),
      );
      expect(res).toEqual({
        ok: true,
        deadlineAt: T0 + TIMEOUT_SEC * 1000,
        alreadyAccepted: false,
      });
      const [accepted] = run.of('nodeHandoffAccepted');
      expect(accepted?.acceptedAt).toBe(T0);
      expect(Number.isFinite(accepted?.deadlineAt)).toBe(true);
    }

    // Main-topic startPending attempt whose folded attempt.acceptedAt is non-finite:
    const dag = validateDag({
      schemaVersion: 2,
      runId: 'accept-corrupt-prior',
      nodes: [{ id: 'write', type: 'goal', goal: 'w', bot: 'cli_a', placement: 'main', timeoutSec: 120 }],
    });
    const events = [
      { ts: 1, type: 'runStarted', runId: 'accept-corrupt-prior', nodeExecutor: 'bot' },
      { ts: 2, type: 'nodeDispatched', nodeId: 'write', instanceId: 'write#001', attemptId: 'write#001/attempts/001', nodeExecutor: 'bot' },
      {
        ts: 3,
        type: 'nodeHandoffPrepared',
        nodeId: 'write',
        instanceId: 'write#001',
        attemptId: 'write#001/attempts/001',
        targetLarkAppId: 'cli_a',
        placement: 'main',
        revision: 1,
        idempotency: { handoff: 'h1', card: 'c1' },
        preparedAt: T0,
      },
      {
        ts: 4,
        type: 'nodeHandoffAccepted',
        nodeId: 'write',
        instanceId: 'write#001',
        attemptId: 'write#001/attempts/001',
        sessionId: 'sess-main',
        acceptedAt: Number.POSITIVE_INFINITY,
        deadlineAt: T0 + 240_000,
        startPending: true,
      },
    ] as unknown as Parameters<typeof appendAcceptedLocked>[0];
    const appended: unknown[] = [];
    const now = T0 + 5_000;
    const outcome = appendAcceptedLocked(
      events,
      ((event: unknown) => appended.push(event)) as Parameters<typeof appendAcceptedLocked>[1],
      dag,
      { attemptId: 'write#001/attempts/001', sessionId: 'sess-main', startedAt: T0 + 2_000 },
      now,
    );
    expect(outcome).toEqual({ ok: true, deadlineAt: now + 120_000, alreadyAccepted: false });
    expect(appended).toEqual([
      expect.objectContaining({
        type: 'nodeHandoffStarted',
        startedAt: now,
        deadlineAt: now + 120_000,
      }),
    ]);
  });

  it('reloads effective DAG inside the lock in recordExternalAccepted when a revision updates timeoutSec', () => {
    const { runDir, journalPath } = seedEditableBotRun('accept-lock-dag', [
      { id: 'write', type: 'goal', goal: 'write', bot: 'cli_a', timeoutSec: 600, depends: [], inputs: [] },
    ]);
    const { attemptId } = dispatchPreparedSent(journalPath, { nodeId: 'write', targetLarkAppId: 'cli_a' });

    hooks.beforeNextLock = () => {
      appendVerifiedRevision(runDir, journalPath, {
        revision: 2,
        dag: {
          schemaVersion: 2,
          runId: 'accept-lock-dag',
          nodes: [
            { id: 'write', type: 'goal', goal: 'write', bot: 'cli_a', timeoutSec: 90, depends: [], inputs: [] },
          ],
        },
        touched: ['write'],
      });
    };

    const res = recordExternalAccepted(
      runDir,
      { attemptId, sessionId: 'sess-1' },
      { now: () => T0 + 1_000 },
    );
    expect(hooks.beforeNextLock).toBeUndefined();
    expect(res).toEqual({
      ok: true,
      deadlineAt: T0 + 1_000 + 90_000,
      alreadyAccepted: false,
    });
  });

  it('normalizes recordExternalStalled `at` to be finite and <= now', async () => {
    const run = new BotRun(reportDag('stall-at-bounds'));
    await run.drive(new FakeExecutor());
    const attemptId = run.openAttempt('write').attemptId;
    run.accept(attemptId, 'sess-1');

    expect(recordExternalStalled(run.runDir, { attemptId, sessionId: 'sess-1', at: Number.NaN }, run.ctx())).toEqual({ ok: true });
    expect(recordExternalStalled(run.runDir, { attemptId, sessionId: 'sess-1', at: Number.POSITIVE_INFINITY }, run.ctx())).toEqual({ ok: true });
    expect(recordExternalStalled(run.runDir, { attemptId, sessionId: 'sess-1', at: Number.NEGATIVE_INFINITY }, run.ctx())).toEqual({ ok: true });
    expect(recordExternalStalled(run.runDir, { attemptId, sessionId: 'sess-1', at: T0 + 999_999 }, run.ctx())).toEqual({ ok: true });
    expect(recordExternalStalled(run.runDir, { attemptId, sessionId: 'sess-1', at: T0 - 5_000 }, run.ctx())).toEqual({ ok: true });

    const ats = run.of('nodeStalled').map((event) => event.at);
    expect(ats).toEqual([T0, T0, T0, T0, T0 - 5_000]);
  });
});

// ─── 4. Revision TOCTOU under lock & staging dir cleanup ───

describe('4. ingestExternalSubmission & stageExternalSubmissionForInstall lock-held contract re-check and staging cleanup', () => {
  it('ingestExternalSubmission re-judges against the locked effective DAG when a revision tightens resultSchema before the lock', async () => {
    const { runDir, journalPath } = seedEditableBotRun('ingest-toctou', [
      {
        id: 'write',
        type: 'goal',
        goal: 'write',
        bot: 'cli_a',
        outputs: { report: { path: 'report.md', kind: 'markdown' } },
        resultSchema: { type: 'object', properties: { message: { type: 'string' } }, required: ['message'] },
        depends: [],
        inputs: [],
      },
    ]);
    const { attemptId } = dispatchPreparedSent(journalPath, { nodeId: 'write', targetLarkAppId: 'cli_a' });
    expect(recordExternalAccepted(runDir, { attemptId, sessionId: 'sess-1' }, { now: () => T0 })).toMatchObject({ ok: true });

    hooks.beforeNextLock = () => {
      appendVerifiedRevision(runDir, journalPath, {
        revision: 2,
        dag: {
          schemaVersion: 2,
          runId: 'ingest-toctou',
          nodes: [
            {
              id: 'write',
              type: 'goal',
              goal: 'write',
              bot: 'cli_a',
              outputs: { report: { path: 'report.md', kind: 'markdown' } },
              resultSchema: {
                type: 'object',
                properties: { message: { type: 'string' }, ticket: { type: 'string' } },
                required: ['message', 'ticket'],
              },
              depends: [],
              inputs: [],
            },
          ],
        },
        touched: ['write'],
      });
    };

    const outcome = await ingestExternalSubmission(runDir, {
      attemptId,
      sessionId: 'sess-1',
      files: [{ key: 'report', data: Buffer.from('# ok\n') }],
      result: { message: 'missing ticket' },
      summary: 'done',
    });

    expect(hooks.beforeNextLock).toBeUndefined();
    expect(outcome).toMatchObject({ ok: false, reason: 'invalid' });
    expect(readJournal(journalPath).some((e) => e.type === 'nodeSucceeded')).toBe(false);
    expect(existsSync(join(runDir, attemptId, 'work'))).toBe(false);
    const submissionsDir = join(runDir, attemptId, 'submissions');
    expect(!existsSync(submissionsDir) || readdirSync(submissionsDir).length === 0).toBe(true);
  });

  it('stageExternalSubmissionForInstall re-judges against the locked effective DAG and cleans stageDir on rejection', async () => {
    const { runDir, journalPath } = seedEditableBotRun('stage-toctou', [
      {
        id: 'write',
        type: 'goal',
        goal: 'write',
        bot: 'cli_a',
        outputs: { report: { path: 'report.md', kind: 'markdown' } },
        resultSchema: { type: 'object', properties: { message: { type: 'string' } }, required: ['message'] },
        depends: [],
        inputs: [],
      },
    ]);
    const { attemptId } = dispatchPreparedSent(journalPath, { nodeId: 'write', targetLarkAppId: 'cli_a' });
    expect(recordExternalAccepted(runDir, { attemptId, sessionId: 'sess-1' }, { now: () => T0 })).toMatchObject({ ok: true });

    hooks.beforeNextLock = () => {
      appendVerifiedRevision(runDir, journalPath, {
        revision: 2,
        dag: {
          schemaVersion: 2,
          runId: 'stage-toctou',
          nodes: [
            {
              id: 'write',
              type: 'goal',
              goal: 'write',
              bot: 'cli_a',
              outputs: { report: { path: 'report.md', kind: 'markdown' } },
              resultSchema: {
                type: 'object',
                properties: { message: { type: 'string' }, reviewer: { type: 'string' } },
                required: ['message', 'reviewer'],
              },
              depends: [],
              inputs: [],
            },
          ],
        },
        touched: ['write'],
      });
    };

    const outcome = await stageExternalSubmissionForInstall(runDir, {
      attemptId,
      sessionId: 'sess-1',
      files: [{ key: 'report', data: Buffer.from('# ok\n') }],
      result: { message: 'missing reviewer' },
      summary: 'done',
    });

    expect(hooks.beforeNextLock).toBeUndefined();
    expect(outcome).toMatchObject({ ok: false, reason: 'invalid' });
    expect(existsSync(join(runDir, attemptId, V3_SUBMISSION_INTENT_FILE))).toBe(false);
    const submissionsDir = join(runDir, attemptId, 'submissions');
    expect(!existsSync(submissionsDir) || readdirSync(submissionsDir).length === 0).toBe(true);
  });

  it('ingestExternalSubmission cleans its own stageDir in finally even when another submission intent or corrupt intent exists', async () => {
    const run = new BotRun(reportDag('ingest-stage-cleanup'));
    await run.drive(new FakeExecutor());
    const attemptId = run.openAttempt('write').attemptId;
    run.accept(attemptId, 'sess-1');

    // Stage a valid submission A first (leaves an active intent with stageTagA).
    expect(await stageExternalSubmissionForInstall(
      run.runDir,
      { attemptId, sessionId: 'sess-1', ...reportFiles('from A'), summary: 'done' },
      run.ctx(),
    )).toEqual({ ok: true, kind: 'staged' });

    const attemptDir = join(run.runDir, attemptId);
    const submissionsDir = join(attemptDir, 'submissions');
    const [stageTagA] = readdirSync(submissionsDir);
    expect(stageTagA).toBeTruthy();

    // Submission B fails schema validation in stageSubmission/judgeStagedSubmission
    // while intent A is on disk; B's stageDir must still be deleted in finally.
    const invalidB = await run.submit(attemptId, {
      sessionId: 'sess-1',
      files: [{ key: 'report', data: Buffer.from('bad result') }],
      result: { message: 123 },
    });
    expect(invalidB).toMatchObject({ ok: false, reason: 'invalid' });
    expect(readdirSync(submissionsDir)).toEqual([stageTagA]);

    // Now test a corrupt intent on disk: an invalid submission must still delete its own stageDir.
    const run2 = new BotRun(reportDag('ingest-corrupt-cleanup'));
    await run2.drive(new FakeExecutor());
    const attemptId2 = run2.openAttempt('write').attemptId;
    run2.accept(attemptId2, 'sess-1');
    const attemptDir2 = join(run2.runDir, attemptId2);
    mkdirSync(attemptDir2, { recursive: true });
    writeFileSync(join(attemptDir2, V3_SUBMISSION_INTENT_FILE), '{corrupt json');

    const invalidC = await run2.submit(attemptId2, {
      sessionId: 'sess-1',
      files: [{ key: 'report', data: Buffer.from('bad result') }],
      result: { message: 999 },
    });
    expect(invalidC).toMatchObject({ ok: false, reason: 'invalid' });
    const subs2 = join(attemptDir2, 'submissions');
    expect(!existsSync(subs2) || readdirSync(subs2).length === 0).toBe(true);

    // Contrast: when THIS submission crashes after writing its own intent, its stageTag matches
    // and its staging dir / intent remain intact for recovery.
    const run3 = new BotRun(reportDag('ingest-own-crash-keep'));
    await run3.drive(new FakeExecutor());
    const attemptId3 = run3.openAttempt('write').attemptId;
    run3.accept(attemptId3, 'sess-1');
    hooks.crashOnNextSucceeded = true;
    await expect(run3.submit(attemptId3, { ...reportFiles('keep me'), sessionId: 'sess-1' }))
      .rejects.toThrow(/simulated crash/);
    expect(existsSync(join(run3.runDir, attemptId3, V3_SUBMISSION_INTENT_FILE))).toBe(true);
    expect(settleExternalInstallIntent(run3.runDir, run3.dag, attemptId3))
      .toMatchObject({ kind: 'committed', outcome: { ok: true, kind: 'succeeded' } });
  });
});

// ─── 5. verifyInstalledSubmissionSync / planSubmissionFiles / stageSubmission ───

describe('5. Manifest validation safety, dot-dot filename boundary, declared path containment, and O_NOFOLLOW', () => {
  it('verifyInstalledSubmissionSync rejects malformed file entries without throwing TypeError', async () => {
    const malformedPayloads: unknown[] = [
      [null],
      ['not-an-object'],
      [{ path: 123, bytes: 1, sha256: 'a'.repeat(64) }],
      [{ path: 'report.md', bytes: -1, sha256: 'a'.repeat(64) }],
      [{ path: 'report.md', bytes: 1.5, sha256: 'a'.repeat(64) }],
      [{ path: 'report.md', bytes: '5', sha256: 'a'.repeat(64) }],
      [{ path: 'report.md', bytes: 5, sha256: 42 }],
      [{ path: 'bad\0name.md', bytes: 5, sha256: 'a'.repeat(64) }],
      [{ path: '/etc/passwd', bytes: 5, sha256: 'a'.repeat(64) }],
      [{ path: '../escape.md', bytes: 5, sha256: 'a'.repeat(64) }],
      [{ path: '..', bytes: 5, sha256: 'a'.repeat(64) }],
    ];

    for (const [idx, files] of malformedPayloads.entries()) {
      const run = new BotRun(reportDag(`verify-malformed-${idx}`));
      await run.drive(new FakeExecutor());
      const attemptId = run.openAttempt('write').attemptId;
      run.accept(attemptId, 'sess-1');

      expect(await stageExternalSubmissionForInstall(
        run.runDir,
        { attemptId, sessionId: 'sess-1', ...reportFiles('ok'), summary: 'done' },
        run.ctx(),
      )).toEqual({ ok: true, kind: 'staged' });

      const attemptDir = join(run.runDir, attemptId);
      const intent = JSON.parse(readFileSync(join(attemptDir, V3_SUBMISSION_INTENT_FILE), 'utf-8')) as { stageTag: string };
      const stagedManifestPath = join(attemptDir, 'submissions', intent.stageTag, 'manifest.json');
      writeJson(stagedManifestPath, {
        schemaVersion: 1,
        status: 'ok',
        summary: 'tampered',
        files,
      });

      expect(() => settleExternalInstallIntent(run.runDir, run.dag, attemptId)).not.toThrow();
      expect(existsSync(join(attemptDir, V3_SUBMISSION_INTENT_FILE))).toBe(false);
      expect(run.of('nodeSucceeded')).toEqual([]);
    }
  });

  it('verifyInstalledSubmissionSync accepts a valid `..notes.md` output while still discarding symlinked or escaping files', async () => {
    const dag = validateDag({
      schemaVersion: 2,
      runId: 'verify-dotdot-name',
      nodes: [
        {
          id: 'write',
          type: 'goal',
          goal: 'write',
          bot: 'cli_a',
          timeoutSec: TIMEOUT_SEC,
        },
      ],
    });
    const run = new BotRun(dag);
    await run.drive(new FakeExecutor());
    const attemptId = run.openAttempt('write').attemptId;
    run.accept(attemptId, 'sess-1');

    const staged = await stageExternalSubmissionForInstall(
      run.runDir,
      {
        attemptId,
        sessionId: 'sess-1',
        files: [{ key: 'notes', name: '..notes.md', data: Buffer.from('# dotdot notes\n') }],
        summary: 'done',
      },
      run.ctx(),
    );
    expect(staged).toEqual({ ok: true, kind: 'staged' });

    const settled = settleExternalInstallIntent(run.runDir, run.dag, attemptId);
    expect(settled).toMatchObject({ kind: 'committed', outcome: { ok: true, kind: 'succeeded' } });
    expect(readFileSync(join(run.runDir, attemptId, 'work', '..notes.md'), 'utf-8')).toBe('# dotdot notes\n');

    // Contrast: replacing a staged file with a symlink before settlement is discarded without following it.
    const run2 = new BotRun(reportDag('verify-work-symlink'));
    await run2.drive(new FakeExecutor());
    const attemptId2 = run2.openAttempt('write').attemptId;
    run2.accept(attemptId2, 'sess-1');
    await stageExternalSubmissionForInstall(
      run2.runDir,
      { attemptId: attemptId2, sessionId: 'sess-1', ...reportFiles('secret'), summary: 'done' },
      run2.ctx(),
    );
    const attemptDir2 = join(run2.runDir, attemptId2);
    const intent2 = JSON.parse(readFileSync(join(attemptDir2, V3_SUBMISSION_INTENT_FILE), 'utf-8')) as { stageTag: string };
    const outsideFile = join(run2.base, 'outside.md');
    writeFileSync(outsideFile, 'secret');
    const stagedReport = join(attemptDir2, 'submissions', intent2.stageTag, 'work', 'report.md');
    unlinkSync(stagedReport);
    symlinkSync(outsideFile, stagedReport);

    expect(settleExternalInstallIntent(run2.runDir, run2.dag, attemptId2)).toEqual({ kind: 'discarded' });
    expect(run2.of('nodeSucceeded')).toEqual([]);
  });

  it('rejects unsafe declaration.path (NUL, absolute, traversal) in planSubmissionFiles before staging anything', async () => {
    for (const [idx, badPath] of [
      ['traversal', '../outside.md'],
      ['nested-traversal', 'sub/../../outside.md'],
      ['absolute', '/tmp/outside-v3-extctrl.md'],
      ['nul', 'report\0.md'],
      ['dotdot', '..'],
    ] as const) {
      const run = new BotRun(reportDag(`unsafe-decl-${idx}`));
      await run.drive(new FakeExecutor());
      const attemptId = run.openAttempt('write').attemptId;
      run.accept(attemptId, 'sess-1');

      // Construct an unvalidated DAG override simulating a tampered/bypassed declaration.path.
      const tamperedDag: V3Dag = {
        ...run.dag,
        nodes: run.dag.nodes.map((n) =>
          n.id === 'write' && n.type === 'goal'
            ? { ...n, outputs: { report: { path: badPath, kind: 'markdown' } } }
            : n,
        ),
      };

      const ingestRes = await ingestExternalSubmission(
        run.runDir,
        { attemptId, sessionId: 'sess-1', ...reportFiles('payload'), summary: 'done' },
        { dag: tamperedDag, now: () => run.clock.t },
      );
      expect(ingestRes).toMatchObject({ ok: false, reason: 'invalid' });

      const stageRes = await stageExternalSubmissionForInstall(
        run.runDir,
        { attemptId, sessionId: 'sess-1', ...reportFiles('payload'), summary: 'done' },
        { dag: tamperedDag, now: () => run.clock.t },
      );
      expect(stageRes).toMatchObject({ ok: false, reason: 'invalid' });
      expect(existsSync(join(run.runDir, attemptId, 'submissions'))).toBe(false);
      expect(existsSync(join(run.runDir, attemptId, 'outside.md'))).toBe(false);
    }
  });

  it('refuses regular-file host reads when the host path is a symlink, dangling symlink, or directory (O_NOFOLLOW + fstat)', async () => {
    const run = new BotRun(reportDag('host-nofollow'));
    await run.drive(new FakeExecutor());
    const attemptId = run.openAttempt('write').attemptId;
    run.accept(attemptId, 'sess-1');

    const hostDir = join(run.base, 'host-inputs');
    mkdirSync(hostDir, { recursive: true });
    const realFile = join(hostDir, 'real.md');
    writeFileSync(realFile, 'real bytes');
    const symFile = join(hostDir, 'sym.md');
    symlinkSync(realFile, symFile);
    const danglingSym = join(hostDir, 'dangling.md');
    symlinkSync(join(hostDir, 'does-not-exist.md'), danglingSym);
    const subDir = join(hostDir, 'dir.md');
    mkdirSync(subDir);

    for (const badHostPath of [symFile, danglingSym, subDir]) {
      const res = await run.submit(attemptId, {
        sessionId: 'sess-1',
        files: [{ key: 'report', data: { path: badHostPath } }],
        result: { message: 'ok' },
      });
      expect(res).toMatchObject({ ok: false, reason: 'invalid' });
    }

    const okRes = await run.submit(attemptId, {
      sessionId: 'sess-1',
      files: [{ key: 'report', data: { path: realFile } }],
      result: { message: 'ok' },
    });
    expect(okRes).toMatchObject({ ok: true, kind: 'succeeded' });
    expect(readFileSync(join(run.runDir, attemptId, 'work', 'report.md'), 'utf-8')).toBe('real bytes');
  });
});
