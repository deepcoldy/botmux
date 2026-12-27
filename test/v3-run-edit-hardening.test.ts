/**
 * Hardening behavioral tests for `src/workflows/v3/run-edit.ts`:
 *   1. Linearized carry forwarding in `settleProposalInJournal` / `finishDecision`
 *      and locked journal-verified pending wait writes (`writePendingRevisionWaitIfActive`).
 *   2. Cold-attach `reconcileV3RevisionProposals` M2 initiator authorization,
 *      stale decision handling (`rec.voided` without `rec.resume`), and carried
 *      wait decision recovery.
 *   3. `newlyMainSessionNodesProblem` seeing newly resolved `newBots` aliases
 *      before checking frozen working directory isolation.
 *   4. Rerun grant path traversal / symlink / pre-post / effective-DAG membership
 *      validation.
 */

import { afterEach, describe, expect, it } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  artifactRef,
  makeAdHocRunEnvelope,
  publishRunEnvelopeOnce,
} from '../src/workflows/v3/run-envelope.js';
import { appendEvent, readJournal } from '../src/workflows/v3/journal.js';
import { DEFAULT_REVISIT_BUDGET_PER_RUN } from '../src/workflows/v3/dag.js';
import { v3RevisionFilePaths } from '../src/workflows/v3/dag-revision.js';
import type { StoredEvent } from '../src/workflows/v3/event-contract.js';
import type { RunChatBinding } from '../src/workflows/v3/grill-state.js';
import {
  applyV3RunEdit,
  decideV3RevisionProposal,
  grantV3RerunBudget,
  postV3RerunGrantCardOnce,
  projectV3RunStatus,
  readV3RevisionWait,
  reconcileV3RevisionProposals,
  recordV3RevisionCardMessage,
  resetV3RerunGrantCardsInFlight,
  resolveCarriedTargetRevision,
  v3RerunGrantCardPosted,
  v3RevisionWaitPath,
  writePendingRevisionWaitIfActive,
  type V3RunEditCaller,
} from '../src/workflows/v3/run-edit.js';

const INITIATOR = 'ou_initiator';
const OTHER = 'ou_other_member';
const ATTACKER = 'ou_attacker';
const MAIN_APP = 'cli_main';
const WORKER_APP = 'cli_worker';

const BINDING: RunChatBinding = {
  larkAppId: MAIN_APP,
  chatId: 'oc_chat',
  rootMessageId: 'om_root',
  ownerOpenId: INITIATOR,
};

const initiatorCaller: V3RunEditCaller = { openId: INITIATOR, origin: 'human' };
const otherCaller: V3RunEditCaller = { openId: OTHER, origin: 'human' };
const mainBotCaller: V3RunEditCaller = { openId: INITIATOR, origin: 'runEvent' };

const tempDirs: string[] = [];
afterEach(() => {
  resetV3RerunGrantCardsInFlight();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function freshDir(prefix = 'v3-run-edit-hardening-'): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function goal(id: string, extra: Record<string, unknown> = {}) {
  return { id, type: 'goal', goal: `do ${id}`, bot: WORKER_APP, depends: [], inputs: [], ...extra };
}

function seedRun(
  baseDir: string,
  runId: string,
  nodes: unknown[],
  opts: {
    ownerless?: boolean;
    nodeWorkingDir?: string;
    nodeExecutor?: 'bot';
    bots?: Record<string, unknown>;
  } = {},
): string {
  const runDir = join(baseDir, runId);
  mkdirSync(runDir, { recursive: true });
  writeJson(join(runDir, 'dag.json'), { schemaVersion: 2, runId, nodes });
  writeJson(join(runDir, 'spec.json'), {
    schemaVersion: 1,
    runId,
    title: 't',
    requirement: 'r',
    nodes: [{
      sketchId: 'a',
      goal: 'do it',
      input_needs: [],
      expected_outputs: ['out'],
      acceptance: 'done',
      risk_gate: false,
      unknowns: [],
    }],
  });
  writeJson(join(runDir, 'bots.snapshot.json'), opts.bots ?? {
    [WORKER_APP]: { larkAppId: WORKER_APP, cliId: 'claude-code', workingDir: '/w' },
    [MAIN_APP]: { larkAppId: MAIN_APP, cliId: 'claude-code', workingDir: '/w' },
  });
  publishRunEnvelopeOnce(runDir, makeAdHocRunEnvelope({
    runId,
    createdAt: '2026-11-03T08:00:00.000Z',
    authorizedAt: '2026-11-03T08:01:00.000Z',
    ...(opts.ownerless ? {} : { authorizedByOpenId: INITIATOR }),
    chatBinding: opts.ownerless
      ? { larkAppId: MAIN_APP, chatId: 'oc_chat', rootMessageId: 'om_root' }
      : BINDING,
    ...(opts.nodeExecutor ? { nodeExecutor: opts.nodeExecutor } : {}),
    ...(opts.nodeWorkingDir ? { nodeWorkingDir: opts.nodeWorkingDir } : {}),
    artifacts: {
      dag: artifactRef(runDir, 'dag.json'),
      spec: artifactRef(runDir, 'spec.json'),
      botSnapshots: artifactRef(runDir, 'bots.snapshot.json'),
    },
  }));
  appendEvent(join(runDir, 'journal.ndjson'), { type: 'runStarted', runId });
  return runDir;
}

function finishNodes(runDir: string, nodeIds: string[]): void {
  const manifestPath = join(runDir, 'm.json');
  writeJson(manifestPath, { schemaVersion: 1, status: 'ok', summary: 'ok', files: [] });
  const journalPath = join(runDir, 'journal.ndjson');
  for (const nodeId of nodeIds) {
    const instanceId = `${nodeId}#001`;
    const attemptId = `${instanceId}/attempts/001`;
    appendEvent(journalPath, { type: 'nodeDispatched', nodeId, instanceId, attemptId });
    appendEvent(journalPath, { type: 'nodeSucceeded', nodeId, instanceId, attemptId, manifestPath });
  }
}

// ─── 1. Carry forwarding & atomic pending wait writes ─────────────────────

describe('1. carry forwarding linearization & atomic pending wait writes', () => {
  it('resolveCarriedTargetRevision follows single-hop and multi-hop chains, ignores uncarried, and breaks cycles', () => {
    const proposal = (revision: number, carriedFrom?: number): StoredEvent => ({
      ts: revision * 10,
      type: 'dagRevisionProposed',
      revision,
      baseRevision: revision - 1,
      sha256: `sha256:s${revision}`,
      patchSha256: `sha256:p${revision}`,
      summary: `rev ${revision}`,
      by: OTHER,
      reasons: ['callerNotInitiator'],
      touched: ['a'],
      ...(carriedFrom !== undefined ? { carriedFrom } : {}),
    });

    const singleHop = [proposal(2), proposal(4, 2)];
    expect(resolveCarriedTargetRevision(singleHop, 2)).toBe(4);
    expect(resolveCarriedTargetRevision(singleHop, 4)).toBeUndefined();
    expect(resolveCarriedTargetRevision(singleHop, 9)).toBeUndefined();

    const multiHop = [proposal(2), proposal(4, 2), proposal(6, 4)];
    expect(resolveCarriedTargetRevision(multiHop, 2)).toBe(6);
    expect(resolveCarriedTargetRevision(multiHop, 4)).toBe(6);

    const cyclic = [proposal(2, 4), proposal(4, 2)];
    expect(resolveCarriedTargetRevision(cyclic, 2)).toBeUndefined();
    const selfLoop = [proposal(2, 2)];
    expect(resolveCarriedTargetRevision(selfLoop, 2)).toBeUndefined();
  });

  it('approving an old revision whose wait has not moved yet linearizes onto its carried successor without returning stale', () => {
    const base = freshDir();
    const runId = 'run-carry-window-approve';
    const runDir = seedRun(base, runId, [goal('a'), goal('b'), goal('c')]);

    expect(applyV3RunEdit({
      baseDir: base,
      runId,
      baseRevision: 1,
      caller: otherCaller,
      patch: [{ op: 'updateNode', nodeId: 'a', set: { goal: 'member edit a' } }],
      resolveNewBotSnapshot: () => { throw new Error('unused'); },
    })).toMatchObject({ kind: 'proposed', revision: 2 });
    recordV3RevisionCardMessage(runDir, 2, 'om_card_2');
    const preMoveWait2 = readV3RevisionWait(runDir, 2)!;

    // Direct edit commits rev 3 and carries rev 2 -> rev 4 in the journal.
    expect(applyV3RunEdit({
      baseDir: base,
      runId,
      baseRevision: 1,
      caller: initiatorCaller,
      patch: [{ op: 'updateNode', nodeId: 'b', set: { goal: 'initiator edit b' } }],
      resolveNewBotSnapshot: () => { throw new Error('unused'); },
    })).toMatchObject({ kind: 'applied', revision: 3, carriedProposals: [{ fromRevision: 2, revision: 4 }] });

    // Simulate the race window: journal has rev 4 (carriedFrom: 2), but waits
    // have NOT moved yet (rev 2 wait is still pending, rev 4 wait does not exist).
    rmSync(v3RevisionWaitPath(runDir, 4));
    writeJson(v3RevisionWaitPath(runDir, 2), preMoveWait2);

    const outcome = decideV3RevisionProposal({
      baseDir: base,
      runId,
      revision: 2,
      decision: 'approve',
      by: INITIATOR,
    });
    expect(outcome).toMatchObject({ kind: 'approved', revision: 4 });

    // Original wait voided with carriedTo -> 4; successor wait atomically written as approved.
    expect(readV3RevisionWait(runDir, 2)).toMatchObject({
      status: 'voided',
      voidReason: 'superseded',
      carriedTo: 4,
    });
    expect(readV3RevisionWait(runDir, 4)).toMatchObject({
      status: 'approved',
      by: INITIATOR,
      cardMessageIds: ['om_card_2'],
    });
    const status = projectV3RunStatus(base, runId);
    expect(status.revision).toBe(4);
    expect(status.pendingProposal).toBeUndefined();
    expect(status.nodes.find((n) => n.id === 'a')?.goal).toBe('member edit a');
    expect(status.nodes.find((n) => n.id === 'b')?.goal).toBe('initiator edit b');
  });

  it('rejecting an old revision across a multi-hop carry window linearizes onto the chain tail', () => {
    const base = freshDir();
    const runId = 'run-carry-window-multihop';
    const runDir = seedRun(base, runId, [goal('a'), goal('b'), goal('c')]);

    expect(applyV3RunEdit({
      baseDir: base,
      runId,
      baseRevision: 1,
      caller: otherCaller,
      patch: [{ op: 'updateNode', nodeId: 'a', set: { goal: 'member edit a' } }],
      resolveNewBotSnapshot: () => { throw new Error('unused'); },
    })).toMatchObject({ kind: 'proposed', revision: 2 });
    const preMoveWait2 = readV3RevisionWait(runDir, 2)!;

    // Carry 2 -> 4, then carry 4 -> 6.
    expect(applyV3RunEdit({
      baseDir: base,
      runId,
      baseRevision: 1,
      caller: initiatorCaller,
      patch: [{ op: 'updateNode', nodeId: 'b', set: { goal: 'edit b' } }],
      resolveNewBotSnapshot: () => { throw new Error('unused'); },
    })).toMatchObject({ kind: 'applied', revision: 3, carriedProposals: [{ fromRevision: 2, revision: 4 }] });
    expect(applyV3RunEdit({
      baseDir: base,
      runId,
      baseRevision: 3,
      caller: initiatorCaller,
      patch: [{ op: 'updateNode', nodeId: 'c', set: { goal: 'edit c' } }],
      resolveNewBotSnapshot: () => { throw new Error('unused'); },
    })).toMatchObject({ kind: 'applied', revision: 5, carriedProposals: [{ fromRevision: 4, revision: 6 }] });

    // Restore rev 2 wait to pending while rev 6 is pending in journal.
    writeJson(v3RevisionWaitPath(runDir, 2), preMoveWait2);

    const outcome = decideV3RevisionProposal({
      baseDir: base,
      runId,
      revision: 2,
      decision: 'reject',
      by: INITIATOR,
    });
    expect(outcome).toMatchObject({ kind: 'rejected', revision: 6 });
    expect(readV3RevisionWait(runDir, 2)).toMatchObject({
      status: 'voided',
      voidReason: 'superseded',
      carriedTo: 6,
    });
    expect(readV3RevisionWait(runDir, 6)).toMatchObject({ status: 'rejected', by: INITIATOR });
    expect(projectV3RunStatus(base, runId).pendingProposal).toBeUndefined();
  });

  it('does not forward to an unrelated proposal that superseded without carriedFrom', () => {
    const base = freshDir();
    const runId = 'run-superseded-not-carried';
    const runDir = seedRun(base, runId, [goal('a'), goal('b')]);

    expect(applyV3RunEdit({
      baseDir: base,
      runId,
      baseRevision: 1,
      caller: otherCaller,
      patch: [{ op: 'updateNode', nodeId: 'a', set: { goal: 'member edit' } }],
      resolveNewBotSnapshot: () => { throw new Error('unused'); },
    })).toMatchObject({ kind: 'proposed', revision: 2 });
    const preWait2 = readV3RevisionWait(runDir, 2)!;

    // Main bot proposes a completely different change (supersedes rev 2 without carriedFrom).
    expect(applyV3RunEdit({
      baseDir: base,
      runId,
      baseRevision: 1,
      caller: mainBotCaller,
      patch: [{ op: 'updateNode', nodeId: 'b', set: { goal: 'main bot edit', timeoutSec: 9999 } }],
      resolveNewBotSnapshot: () => { throw new Error('unused'); },
    })).toMatchObject({ kind: 'proposed', revision: 3 });

    // Even if rev 2 wait was still pending, clicking rev 2 must be stale and must NOT decide rev 3.
    writeJson(v3RevisionWaitPath(runDir, 2), preWait2);
    expect(decideV3RevisionProposal({
      baseDir: base,
      runId,
      revision: 2,
      decision: 'approve',
      by: INITIATOR,
    })).toMatchObject({ kind: 'stale', revision: 2 });
    expect(projectV3RunStatus(base, runId).pendingProposal?.revision).toBe(3);
  });

  it('writePendingRevisionWaitIfActive never overwrites an existing wait or resurrects a ghost wait for a closed revision', () => {
    const base = freshDir();
    const runId = 'run-atomic-wait-write';
    const runDir = seedRun(base, runId, [goal('a'), goal('b')]);
    const journalPath = join(runDir, 'journal.ndjson');

    expect(applyV3RunEdit({
      baseDir: base,
      runId,
      baseRevision: 1,
      caller: otherCaller,
      patch: [{ op: 'updateNode', nodeId: 'a', set: { goal: 'member edit' } }],
      resolveNewBotSnapshot: () => { throw new Error('unused'); },
    })).toMatchObject({ kind: 'proposed', revision: 2 });

    const originalWait = readV3RevisionWait(runDir, 2)!;

    // 1. If wait already exists (even pending), must return 'exists' and not clobber it.
    expect(writePendingRevisionWaitIfActive(runDir, journalPath, {
      ...originalWait,
      createdAt: originalWait.createdAt + 9999,
    })).toBe('exists');
    expect(readV3RevisionWait(runDir, 2)?.createdAt).toBe(originalWait.createdAt);

    // 2. If wait file was missing while journal is still pending, writes it ('written').
    rmSync(v3RevisionWaitPath(runDir, 2));
    expect(writePendingRevisionWaitIfActive(runDir, journalPath, originalWait)).toBe('written');
    expect(readV3RevisionWait(runDir, 2)?.status).toBe('pending');

    // 3. Approve rev 2 -> journal closes rev 2.
    expect(decideV3RevisionProposal({
      baseDir: base,
      runId,
      revision: 2,
      decision: 'approve',
      by: INITIATOR,
    })).toMatchObject({ kind: 'approved', revision: 2 });

    // Existing approved wait must NOT be overwritten back to pending.
    expect(writePendingRevisionWaitIfActive(runDir, journalPath, {
      ...originalWait,
      status: 'pending',
    })).toBe('exists');
    expect(readV3RevisionWait(runDir, 2)?.status).toBe('approved');

    // Even if wait file is removed, a closed revision must NOT get a resurrected ghost pending wait.
    rmSync(v3RevisionWaitPath(runDir, 2));
    expect(writePendingRevisionWaitIfActive(runDir, journalPath, {
      ...originalWait,
      status: 'pending',
    })).toBe('inactive');
    expect(existsSync(v3RevisionWaitPath(runDir, 2))).toBe(false);
  });
});

// ─── 2. Cold-attach M2 initiator authorization & recovery ─────────────────

describe('2. reconcileV3RevisionProposals M2 auth, stale handling & carried recovery', () => {
  it('refuses to sign as system when persisted approved/rejected wait has missing or forged by, resetting to pending', () => {
    for (const [label, forgedWaitPatch] of [
      ['missing by on approved wait', { status: 'approved' as const, by: undefined }],
      ['forged attacker by on approved wait', { status: 'approved' as const, by: ATTACKER }],
      ['system by on approved wait', { status: 'approved' as const, by: 'system' }],
      ['forged attacker by on rejected wait', { status: 'rejected' as const, by: ATTACKER }],
    ] as const) {
      const base = freshDir();
      const runId = `run-reconcile-auth-${label.replace(/[^a-z0-9]+/gi, '-')}`;
      const runDir = seedRun(base, runId, [goal('a')]);

      expect(applyV3RunEdit({
        baseDir: base,
        runId,
        baseRevision: 1,
        caller: otherCaller,
        patch: [{ op: 'updateNode', nodeId: 'a', set: { goal: 'forged edit' } }],
        resolveNewBotSnapshot: () => { throw new Error('unused'); },
      })).toMatchObject({ kind: 'proposed', revision: 2 });

      const wait2 = readV3RevisionWait(runDir, 2)!;
      const tampered = { ...wait2, status: forgedWaitPatch.status, resolvedAt: Date.now() };
      if (forgedWaitPatch.by === undefined) delete tampered.by;
      else tampered.by = forgedWaitPatch.by;
      writeJson(v3RevisionWaitPath(runDir, 2), tampered);

      const recs = reconcileV3RevisionProposals(base, MAIN_APP);
      expect(recs).toHaveLength(1);
      expect(recs[0]!.resume).toBe(false);
      expect(recs[0]!.repost.map((v) => v.revision)).toEqual([2]);
      expect(recs[0]!.voided).toEqual([]);

      // Wait was reset to pending without forged actor/resolution fields.
      const healedWait = readV3RevisionWait(runDir, 2)!;
      expect(healedWait.status).toBe('pending');
      expect(healedWait.by).toBeUndefined();
      expect(healedWait.resolvedAt).toBeUndefined();

      // Journal never accepted or rejected rev 2 on an unauthorized actor's behalf.
      const events = readJournal(join(runDir, 'journal.ndjson'));
      expect(events.some((e) => e.type === 'dagRevised')).toBe(false);
      expect(events.some((e) => e.type === 'dagRevisionApproved')).toBe(false);
      expect(events.some((e) => e.type === 'dagRevisionRejected')).toBe(false);
      expect(projectV3RunStatus(base, runId).pendingProposal?.revision).toBe(2);
    }
  });

  it('refuses to heal an approved wait on a run without an authenticated initiator', () => {
    const base = freshDir();
    const runId = 'run-reconcile-ownerless';
    const runDir = seedRun(base, runId, [goal('a')], { ownerless: true });
    // Seed a synthetic pending proposal & tampered approved wait on the ownerless run.
    appendEvent(join(runDir, 'journal.ndjson'), {
      type: 'dagRevisionProposed',
      revision: 2,
      baseRevision: 1,
      sha256: 'sha256:deadbeef',
      patchSha256: 'sha256:deadbeef',
      summary: '改 1 节点',
      by: OTHER,
      reasons: ['callerNotInitiator'],
      touched: ['a'],
    });
    mkdirSync(join(runDir, 'waits', 'revisions'), { recursive: true });
    writeJson(v3RevisionWaitPath(runDir, 2), {
      runId,
      revision: 2,
      status: 'approved',
      by: ATTACKER,
      createdAt: Date.now(),
      resolvedAt: Date.now(),
      view: {
        revision: 2,
        baseRevision: 1,
        summary: '改 1 节点',
        reasons: ['callerNotInitiator'],
        changes: {
          added: [], removed: [], changed: ['a'], dependsChanged: [], reassigned: [], rerun: [],
          newBots: [], hostNodes: [], gateChanges: [],
        },
        proposedBy: OTHER,
      },
    });

    const recs = reconcileV3RevisionProposals(base, MAIN_APP);
    expect(recs).toHaveLength(1);
    expect(recs[0]!.resume).toBe(false);
    expect(recs[0]!.repost.map((v) => v.revision)).toEqual([2]);
    expect(readV3RevisionWait(runDir, 2)?.status).toBe('pending');
    expect(readJournal(join(runDir, 'journal.ndjson')).some((e) => e.type === 'dagRevised')).toBe(false);
  });

  it('when finishDecision returns stale on cold attach, pushes V3VoidedProposal to rec.voided and does not set rec.resume', () => {
    const base = freshDir();
    const runId = 'run-reconcile-stale';
    const runDir = seedRun(base, runId, [goal('a')]);

    expect(applyV3RunEdit({
      baseDir: base,
      runId,
      baseRevision: 1,
      caller: otherCaller,
      patch: [{ op: 'updateNode', nodeId: 'a', set: { goal: 'member edit' } }],
      resolveNewBotSnapshot: () => { throw new Error('unused'); },
    })).toMatchObject({ kind: 'proposed', revision: 2 });
    recordV3RevisionCardMessage(runDir, 2, 'om_card_stale');

    // Legitimate initiator approved the wait, then the revision's pinned file
    // was corrupted/lost before journal append (so replan returns stale).
    const wait2 = readV3RevisionWait(runDir, 2)!;
    writeJson(v3RevisionWaitPath(runDir, 2), { ...wait2, status: 'approved', by: INITIATOR, resolvedAt: Date.now() });
    rmSync(v3RevisionFilePaths(runDir, 2).patch);

    const recs = reconcileV3RevisionProposals(base, MAIN_APP);
    expect(recs).toHaveLength(1);
    expect(recs[0]!.resume).toBe(false);
    expect(recs[0]!.voided).toEqual([expect.objectContaining({
      revision: 2,
      reason: 'stale',
      cardMessageIds: ['om_card_stale'],
    })]);
    expect(readV3RevisionWait(runDir, 2)).toMatchObject({ status: 'voided', voidReason: 'stale' });
    // Idempotent on second cold attach.
    expect(reconcileV3RevisionProposals(base, MAIN_APP)).toEqual([]);
  });

  it('recovers a carried proposal when the old wait already persisted a legitimate initiator decision before crash', () => {
    for (const status of ['approved', 'rejected'] as const) {
      const base = freshDir();
      const runId = `run-reconcile-carry-${status}`;
      const runDir = seedRun(base, runId, [goal('a'), goal('b')]);

      expect(applyV3RunEdit({
        baseDir: base,
        runId,
        baseRevision: 1,
        caller: otherCaller,
        patch: [{ op: 'updateNode', nodeId: 'a', set: { goal: 'member edit a' } }],
        resolveNewBotSnapshot: () => { throw new Error('unused'); },
      })).toMatchObject({ kind: 'proposed', revision: 2 });
      recordV3RevisionCardMessage(runDir, 2, 'om_card_2');
      const wait2 = readV3RevisionWait(runDir, 2)!;

      // Direct edit carries rev 2 -> rev 4 in journal.
      expect(applyV3RunEdit({
        baseDir: base,
        runId,
        baseRevision: 1,
        caller: initiatorCaller,
        patch: [{ op: 'updateNode', nodeId: 'b', set: { goal: 'initiator edit b' } }],
        resolveNewBotSnapshot: () => { throw new Error('unused'); },
      })).toMatchObject({ kind: 'applied', revision: 3, carriedProposals: [{ fromRevision: 2, revision: 4 }] });

      // Simulate crash: rev 2 wait had persisted the initiator's decision, rev 4 wait never landed.
      rmSync(v3RevisionWaitPath(runDir, 4));
      writeJson(v3RevisionWaitPath(runDir, 2), { ...wait2, status, by: INITIATOR, resolvedAt: Date.now() });

      const recs = reconcileV3RevisionProposals(base, MAIN_APP);
      expect(recs).toHaveLength(1);
      expect(recs[0]!.resume).toBe(true);
      expect(recs[0]!.repost).toEqual([]);
      expect(recs[0]!.moved).toEqual([]);
      expect(recs[0]!.voided).toEqual([]);

      // Old wait cleaned up as voided + carriedTo: 4; successor wait settled accordingly.
      expect(readV3RevisionWait(runDir, 2)).toMatchObject({
        status: 'voided',
        voidReason: 'superseded',
        carriedTo: 4,
      });
      expect(readV3RevisionWait(runDir, 4)).toMatchObject({
        status,
        by: INITIATOR,
        cardMessageIds: ['om_card_2'],
      });
      const projected = projectV3RunStatus(base, runId);
      expect(projected.pendingProposal).toBeUndefined();
      expect(projected.revision).toBe(status === 'approved' ? 4 : 3);
      expect(projected.nodes.find((n) => n.id === 'a')?.goal).toBe(status === 'approved' ? 'member edit a' : 'do a');

      // Idempotent on second cold attach.
      expect(reconcileV3RevisionProposals(base, MAIN_APP)).toEqual([]);
    }
  });

  it('refuses to forward an unauthorized old wait decision during carriedFrom crash recovery', () => {
    const base = freshDir();
    const runId = 'run-reconcile-carry-forged';
    const runDir = seedRun(base, runId, [goal('a'), goal('b')]);

    expect(applyV3RunEdit({
      baseDir: base,
      runId,
      baseRevision: 1,
      caller: otherCaller,
      patch: [{ op: 'updateNode', nodeId: 'a', set: { goal: 'member edit a' } }],
      resolveNewBotSnapshot: () => { throw new Error('unused'); },
    })).toMatchObject({ kind: 'proposed', revision: 2 });
    recordV3RevisionCardMessage(runDir, 2, 'om_card_2');
    const wait2 = readV3RevisionWait(runDir, 2)!;

    expect(applyV3RunEdit({
      baseDir: base,
      runId,
      baseRevision: 1,
      caller: initiatorCaller,
      patch: [{ op: 'updateNode', nodeId: 'b', set: { goal: 'initiator edit b' } }],
      resolveNewBotSnapshot: () => { throw new Error('unused'); },
    })).toMatchObject({ kind: 'applied', revision: 3, carriedProposals: [{ fromRevision: 2, revision: 4 }] });

    // Tamper old wait with attacker's approval and drop rev 4 wait.
    rmSync(v3RevisionWaitPath(runDir, 4));
    writeJson(v3RevisionWaitPath(runDir, 2), { ...wait2, status: 'approved', by: ATTACKER, resolvedAt: Date.now() });

    const recs = reconcileV3RevisionProposals(base, MAIN_APP);
    expect(recs).toHaveLength(1);
    expect(recs[0]!.resume).toBe(false);
    expect(recs[0]!.moved).toEqual([expect.objectContaining({ fromRevision: 2, revision: 4, cardMessageIds: ['om_card_2'] })]);

    // Rev 4 remains pending for the real initiator; journal did NOT apply rev 4.
    expect(readV3RevisionWait(runDir, 4)).toMatchObject({ status: 'pending', cardMessageIds: ['om_card_2'] });
    expect(readV3RevisionWait(runDir, 2)).toMatchObject({ status: 'voided', carriedTo: 4 });
    expect(projectV3RunStatus(base, runId)).toMatchObject({
      revision: 3,
      pendingProposal: { revision: 4 },
    });
  });
});

// ─── 3. newlyMainSessionNodesProblem with newBots alias resolution ────────

describe('3. newlyMainSessionNodesProblem resolves newBots aliases before checking frozen workingDir', () => {
  it('refuses adding a main-topic node via an unregistered alias that resolves to the main bot when frozen dir differs', () => {
    const base = freshDir();
    const sessionDir = join(base, 'session');
    const frozenDir = join(base, 'frozen');
    mkdirSync(sessionDir);
    mkdirSync(frozenDir);

    const runId = 'run-alias-add-main';
    seedRun(base, runId, [goal('a', { bot: WORKER_APP })], {
      nodeExecutor: 'bot',
      nodeWorkingDir: frozenDir,
      bots: {
        [WORKER_APP]: { larkAppId: WORKER_APP, cliId: 'claude-code', workingDir: base },
      },
    });

    const outcome = applyV3RunEdit({
      baseDir: base,
      runId,
      baseRevision: 1,
      caller: initiatorCaller,
      patch: [{ op: 'addNode', node: goal('summary', { bot: 'main-alias', placement: 'main' }) }],
      mainTopic: { available: true },
      mainSessionDir: sessionDir,
      resolveNewBotSnapshot: (selector) => {
        if (selector === 'main-alias') return { larkAppId: MAIN_APP, cliId: 'claude-code', workingDir: base } as never;
        throw new Error(`unknown bot ${selector}`);
      },
    });

    expect(outcome.kind).toBe('invalid');
    if (outcome.kind === 'invalid') {
      expect(outcome.problems.join('\n')).toContain('summary');
      expect(outcome.problems.join('\n')).toContain(sessionDir);
    }
    expect(projectV3RunStatus(base, runId).revision).toBe(1);
  });

  it('refuses reassigning a main-topic node to an unregistered main-bot alias when frozen dir differs, while allowing other bots or matching dir', () => {
    const base = freshDir();
    const sessionDir = join(base, 'session');
    const frozenDir = join(base, 'frozen');
    mkdirSync(sessionDir);
    mkdirSync(frozenDir);

    const runId = 'run-alias-reassign-main';
    seedRun(base, runId, [goal('a', { bot: WORKER_APP, placement: 'main' })], {
      nodeExecutor: 'bot',
      nodeWorkingDir: frozenDir,
      bots: {
        [WORKER_APP]: { larkAppId: WORKER_APP, cliId: 'claude-code', workingDir: base },
      },
    });

    const resolveAlias = (selector: string) => {
      if (selector === 'main-alias') return { larkAppId: MAIN_APP, cliId: 'claude-code', workingDir: base } as never;
      if (selector === 'other-alias') return { larkAppId: 'cli_other', cliId: 'claude-code', workingDir: base } as never;
      throw new Error(`unknown bot ${selector}`);
    };

    // Reassigning a placement: 'main' node to an alias of the main bot is refused.
    const refused = applyV3RunEdit({
      baseDir: base,
      runId,
      baseRevision: 1,
      caller: initiatorCaller,
      patch: [{ op: 'reassign', nodeId: 'a', bot: 'main-alias' }],
      mainTopic: { available: true },
      mainSessionDir: sessionDir,
      resolveNewBotSnapshot: resolveAlias,
    });
    expect(refused.kind).toBe('invalid');
    if (refused.kind === 'invalid') expect(refused.problems.join('\n')).toContain(sessionDir);

    // Control 1: alias resolving to a DIFFERENT bot is allowed.
    const allowedOther = applyV3RunEdit({
      baseDir: base,
      runId,
      baseRevision: 1,
      caller: initiatorCaller,
      patch: [{ op: 'reassign', nodeId: 'a', bot: 'other-alias' }],
      mainTopic: { available: true },
      mainSessionDir: sessionDir,
      resolveNewBotSnapshot: resolveAlias,
    });
    expect(allowedOther).toMatchObject({ kind: 'applied', revision: 2 });

    // Control 2: alias resolving to the main bot IS allowed when mainSessionDir matches frozenDir.
    const allowedSameDir = applyV3RunEdit({
      baseDir: base,
      runId,
      baseRevision: 2,
      caller: initiatorCaller,
      patch: [{ op: 'reassign', nodeId: 'a', bot: 'main-alias' }],
      mainTopic: { available: true },
      mainSessionDir: frozenDir,
      resolveNewBotSnapshot: resolveAlias,
    });
    expect(allowedSameDir).toMatchObject({ kind: 'applied', revision: 3 });
  });
});

// ─── 4. Rerun grant path traversal, symlink & DAG membership hardening ────

describe('4. rerun grant path traversal, symlink, pre-post & DAG membership hardening', () => {
  it('validates runId and block before posting card and rejects traversal / invalid tier / invalid epoch', async () => {
    const base = freshDir();
    const runId = 'run-grant-validate';
    seedRun(base, runId, [goal('a')]);

    let postCalls = 0;
    const post = async () => {
      postCalls += 1;
      return 'om_should_not_post';
    };

    const badBlocks = [
      { nodeId: '../escape', tier: 'pair' as const, epoch: 0 },
      { nodeId: 'a/b', tier: 'pair' as const, epoch: 0 },
      { nodeId: '..', tier: 'pair' as const, epoch: 0 },
      { nodeId: '.', tier: 'pair' as const, epoch: 0 },
      { nodeId: '', tier: 'pair' as const, epoch: 0 },
      { nodeId: 'a', tier: 'invalid' as unknown as 'pair', epoch: 0 },
      { nodeId: 'a', tier: 'pair' as const, epoch: -1 },
      { nodeId: 'a', tier: 'pair' as const, epoch: 1.5 },
      { nodeId: 'a', tier: 'pair' as const, epoch: Number.NaN },
    ];

    for (const block of badBlocks) {
      expect(() => v3RerunGrantCardPosted(base, runId, block)).toThrow();
      await expect(postV3RerunGrantCardOnce({ baseDir: base, runId, block, post })).rejects.toThrow();
    }
    expect(() => v3RerunGrantCardPosted(base, '../escape', { nodeId: 'a', tier: 'pair', epoch: 0 })).toThrow();
    await expect(postV3RerunGrantCardOnce({
      baseDir: base,
      runId: '../escape',
      block: { nodeId: 'a', tier: 'pair', epoch: 0 },
      post,
    })).rejects.toThrow();

    expect(postCalls).toBe(0);
    expect(existsSync(join(base, 'escape.pair.0.json'))).toBe(false);
  });

  it('v3RerunGrantCardPosted uses lstatSync and rejects symlink markers and symlinked rerun-grants directories', async () => {
    const base = freshDir();
    const runId = 'run-grant-symlink';
    const runDir = seedRun(base, runId, [goal('a')]);
    const grantsDir = join(runDir, 'waits', 'rerun-grants');
    mkdirSync(grantsDir, { recursive: true });

    const externalTarget = join(base, 'outside.json');
    writeFileSync(externalTarget, '{"fake":true}\n');

    const block = { nodeId: 'a', tier: 'pair' as const, epoch: 0 };
    const markerPath = join(grantsDir, 'a.pair.0.json');

    // Symlink pointing to an existing regular file must NOT count as posted.
    symlinkSync(externalTarget, markerPath);
    expect(v3RerunGrantCardPosted(base, runId, block)).toBe(false);
    // And attempting to post over a pre-planted symlink must fail closed rather than overwriting outside target.
    await expect(postV3RerunGrantCardOnce({
      baseDir: base,
      runId,
      block,
      post: async () => 'om_card',
    })).rejects.toThrow();
    expect(existsSync(externalTarget)).toBe(true);

    // Dangling symlink must also return false.
    rmSync(markerPath);
    symlinkSync(join(base, 'nonexistent.json'), markerPath);
    expect(v3RerunGrantCardPosted(base, runId, block)).toBe(false);

    // Symlinked waits/rerun-grants directory pointing to a dir with a real marker file must return false.
    rmSync(grantsDir, { recursive: true, force: true });
    const decoyDir = join(base, 'decoy-grants');
    mkdirSync(decoyDir, { recursive: true });
    writeFileSync(join(decoyDir, 'a.pair.0.json'), '{"fake":true}\n');
    symlinkSync(decoyDir, grantsDir);
    expect(v3RerunGrantCardPosted(base, runId, block)).toBe(false);
    await expect(postV3RerunGrantCardOnce({
      baseDir: base,
      runId,
      block,
      post: async () => 'om_card',
    })).rejects.toThrow();
  });

  it('grantV3RerunBudget validates parameters at entry and requires nodeId to exist in the current effective DAG', () => {
    const base = freshDir();
    const runId = 'run-grant-dag-member';
    const budgetNodes = Array.from({ length: DEFAULT_REVISIT_BUDGET_PER_RUN }, (_, i) => `n${i}`);
    const runDir = seedRun(base, runId, ['keep', 'removed', ...budgetNodes].map((id) => goal(id)));
    finishNodes(runDir, ['keep', ...budgetNodes]);

    // Exhaust the run-wide revisit budget via direct reruns of n0..n{N-1}.
    for (let i = 0; i < budgetNodes.length; i++) {
      expect(applyV3RunEdit({
        baseDir: base,
        runId,
        baseRevision: i + 1,
        caller: initiatorCaller,
        patch: [{ op: 'rerunNode', nodeId: budgetNodes[i]! }],
        resolveNewBotSnapshot: () => { throw new Error('unused'); },
      })).toMatchObject({ kind: 'applied', revision: i + 2 });
    }
    const afterBudgetRev = budgetNodes.length + 1;

    // Remove node `removed` in the next revision.
    expect(applyV3RunEdit({
      baseDir: base,
      runId,
      baseRevision: afterBudgetRev,
      caller: initiatorCaller,
      patch: [{ op: 'removeNode', nodeId: 'removed' }],
      resolveNewBotSnapshot: () => { throw new Error('unused'); },
    })).toMatchObject({ kind: 'applied', revision: afterBudgetRev + 1 });

    // Confirm run-wide budget is indeed spent on `keep`.
    const refusedKeep = applyV3RunEdit({
      baseDir: base,
      runId,
      baseRevision: afterBudgetRev + 1,
      caller: mainBotCaller,
      patch: [{ op: 'rerunNode', nodeId: 'keep' }],
      resolveNewBotSnapshot: () => { throw new Error('unused'); },
    });
    expect(refusedKeep).toMatchObject({ kind: 'invalid', rerunBudget: { nodeId: 'keep', tier: 'run' } });
    const block = refusedKeep.kind === 'invalid' ? refusedKeep.rerunBudget! : undefined!;

    const beforeGrants = readJournal(join(runDir, 'journal.ndjson')).filter((e) => e.type === 'revisitBudgetGranted').length;

    // Invalid entry parameters must return stale and never touch the journal.
    for (const bad of [
      { nodeId: '../escape', tier: block.tier, epoch: block.epoch },
      { nodeId: 'a/b', tier: block.tier, epoch: block.epoch },
      { nodeId: '..', tier: block.tier, epoch: block.epoch },
      { nodeId: 'keep', tier: 'bogus' as unknown as 'run', epoch: block.epoch },
      { nodeId: 'keep', tier: block.tier, epoch: -1 },
      { nodeId: 'keep', tier: block.tier, epoch: 0.5 },
    ]) {
      expect(grantV3RerunBudget({ baseDir: base, runId, ...bad, by: INITIATOR })).toMatchObject({ kind: 'stale' });
    }

    // Valid-syntax nodeIds NOT in the current effective DAG (never existed OR removed) must be refused.
    expect(grantV3RerunBudget({
      baseDir: base,
      runId,
      nodeId: 'never_existed',
      tier: block.tier,
      epoch: block.epoch,
      by: INITIATOR,
    })).toMatchObject({ kind: 'stale' });
    expect(grantV3RerunBudget({
      baseDir: base,
      runId,
      nodeId: 'removed',
      tier: block.tier,
      epoch: block.epoch,
      by: INITIATOR,
    })).toMatchObject({ kind: 'stale' });

    expect(readJournal(join(runDir, 'journal.ndjson')).filter((e) => e.type === 'revisitBudgetGranted')).toHaveLength(beforeGrants);

    // Control: a node that IS in the current effective DAG succeeds.
    expect(grantV3RerunBudget({
      baseDir: base,
      runId,
      nodeId: 'keep',
      tier: block.tier,
      epoch: block.epoch,
      by: INITIATOR,
    })).toEqual({ kind: 'granted', tier: 'run' });
    expect(readJournal(join(runDir, 'journal.ndjson')).filter((e) => e.type === 'revisitBudgetGranted')).toHaveLength(beforeGrants + 1);
  });
});
