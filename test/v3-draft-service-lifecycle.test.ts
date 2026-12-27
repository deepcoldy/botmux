/**
 * Pure behavioral lifecycle tests for Workflow V3 hostArchitect & WorkflowDraftService:
 *  1. Cancel / timeout / abandon races across hostArchitect and launchArchitect.
 *  2. Deleted-draft orphan session cleanup without infinite retry loops.
 *  3. Bounded orphan retry memory, expired offeredProjects sweeping, and idempotent dispose().
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { hostApproveSpec, hostArchitect, hostNew, hostSpecFinalize, type ArchitectDeps } from '../src/workflows/v3/host.js';
import { readGrillState } from '../src/workflows/v3/grill-state.js';
import {
  DRAFT_PROJECT_OFFER_TTL_MS,
  WORKFLOW_DRAFT_MAX_MEMORY_ORPHANS,
  WorkflowDraftError,
  WorkflowDraftService,
  type DraftClarifier,
  type WorkflowDraftProjectCandidate,
} from '../src/workflows/v3/draft-service.js';
import { readWorkflowDraft, writeWorkflowDraft } from '../src/workflows/v3/draft-store.js';
import {
  DAG_NODES,
  MAIN,
  NOTES,
  OWNER,
  SKETCHES,
  architectSettled,
  fakeClarifier,
  makeService,
  specMarkdown,
} from './helpers/workflow-draft-fakes.js';

let base: string;
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'v3-draft-lifecycle-'));
});
afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

const DUMMY_BOT = {
  larkAppId: MAIN,
  name: 'main',
  cliId: 'claude-code' as const,
  workingDir: '/tmp',
};

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

async function errorCode(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof WorkflowDraftError) return error.code;
    throw error;
  }
  return 'ok';
}

const specBlock = () => `够了\n<botmux-spec>\n${specMarkdown(SKETCHES)}\n</botmux-spec>`;

async function createSpecApprovedDraft(h: ReturnType<typeof makeService>, service: WorkflowDraftService = h.service): Promise<string> {
  const view = await service.create(OWNER, { goal: '帮我出一份代码风险报告' });
  h.clarify.reply(specBlock());
  const fin = await service.finalizeSpec(view.runId, OWNER, {});
  expect(fin.ok).toBe(true);
  await service.approveSpec(view.runId, OWNER);
  return view.runId;
}

function createHostApprovedRun(baseDir: string): { runId: string; runDir: string } {
  const { runId, runDir, state } = hostNew({ goal: 'host cancel race', baseDir });
  writeFileSync(state.specPath, specMarkdown(SKETCHES));
  expect(hostSpecFinalize(runDir).ok).toBe(true);
  hostApproveSpec(runDir);
  return { runId, runDir };
}

describe('hostArchitect cancel race guard', () => {
  it('retreats to spec_approved and never advances to dag_ready when cancelSignal aborts during runArchitect', async () => {
    const { runId, runDir } = createHostApprovedRun(base);
    const controller = new AbortController();
    let loadDagCalls = 0;

    const deps: ArchitectDeps = {
      runArchitect: async (input) => {
        const dagPath = join(input.attempt.attemptDir, 'dag.json');
        const notesPath = join(input.attempt.attemptDir, 'architect-notes.md');
        const manifestPath = join(input.attempt.attemptDir, 'manifest.json');
        writeFileSync(dagPath, JSON.stringify({ schemaVersion: 2, runId, nodes: DAG_NODES }));
        writeFileSync(notesPath, NOTES);
        writeFileSync(manifestPath, JSON.stringify({ schemaVersion: 1, status: 'ok', summary: 'ok', files: [] }));
        // Abort fires while runArchitect finishes, yet runArchitect still returns ok.
        controller.abort();
        return { status: 'ok', dagPath, notesPath, manifestPath };
      },
      loadDag: () => {
        loadDagCalls += 1;
        return { schemaVersion: 2, runId, nodes: DAG_NODES };
      },
      botSnapshot: DUMMY_BOT,
      resolveLarkAppSecret: () => undefined,
      cancelSignal: controller.signal,
    };

    const outcome = await hostArchitect(runDir, deps);
    expect(outcome.ok).toBe(false);
    expect(outcome.state.status).toBe('spec_approved');
    expect(outcome.problems).toEqual(['编排已取消']);
    expect(outcome.attemptDir).toBeTruthy();
    expect(loadDagCalls).toBe(0);

    const persisted = readGrillState(runDir)!;
    expect(persisted.status).toBe('spec_approved');
    expect(persisted.dagPath).toBeUndefined();
    expect(persisted.problems).toEqual(['编排已取消']);
  });

  it('retreats to spec_approved when cancelSignal aborts right before transition to dag_ready', async () => {
    const { runId, runDir } = createHostApprovedRun(base);
    const controller = new AbortController();

    const deps: ArchitectDeps = {
      runArchitect: async (input) => {
        const dagPath = join(input.attempt.attemptDir, 'dag.json');
        const notesPath = join(input.attempt.attemptDir, 'architect-notes.md');
        const manifestPath = join(input.attempt.attemptDir, 'manifest.json');
        writeFileSync(dagPath, JSON.stringify({ schemaVersion: 2, runId, nodes: DAG_NODES }));
        writeFileSync(notesPath, NOTES);
        writeFileSync(manifestPath, JSON.stringify({ schemaVersion: 1, status: 'ok', summary: 'ok', files: [] }));
        return { status: 'ok', dagPath, notesPath, manifestPath };
      },
      loadDag: () => {
        // Simulate abort landing synchronously before transition('dag_ready').
        controller.abort();
        return { schemaVersion: 2, runId, nodes: DAG_NODES };
      },
      botSnapshot: DUMMY_BOT,
      resolveLarkAppSecret: () => undefined,
      cancelSignal: controller.signal,
    };

    const outcome = await hostArchitect(runDir, deps);
    expect(outcome.ok).toBe(false);
    expect(outcome.state.status).toBe('spec_approved');
    expect(outcome.problems).toEqual(['编排已取消']);
    expect(readGrillState(runDir)!.status).toBe('spec_approved');
    expect(readGrillState(runDir)!.dagPath).toBeUndefined();
  });
});

describe('WorkflowDraftService.launchArchitect cancel/timeout/abandon races', () => {
  it('cancelArchitect while worker still resolves ok: records cancelled, never succeeded, skips flowChanged/noteModelOk', async () => {
    const gate = deferred();
    const entered = deferred();
    const h = makeService(base, {
      runArchitect: async (input) => {
        entered.resolve();
        await gate.promise;
        // Intentionally ignore cancelSignal and return an ok DAG payload.
        const dagPath = join(input.attempt.attemptDir, 'dag.json');
        const notesPath = join(input.attempt.attemptDir, 'architect-notes.md');
        const manifestPath = join(input.attempt.attemptDir, 'manifest.json');
        writeFileSync(dagPath, JSON.stringify({ schemaVersion: 2, runId: input.runId, nodes: DAG_NODES }));
        writeFileSync(notesPath, NOTES);
        writeFileSync(manifestPath, JSON.stringify({ schemaVersion: 1, status: 'ok', summary: 'ok', files: [] }));
        return { status: 'ok', dagPath, notesPath, manifestPath };
      },
    });

    const runId = await createSpecApprovedDraft(h);
    const runDir = join(base, runId);
    // Clear modelCalls recorded during clarify so we can prove launchArchitect did NOT call noteModelOk().
    const pre = readWorkflowDraft(runDir)!;
    delete pre.modelCalls;
    writeWorkflowDraft(runDir, pre);

    await h.service.startArchitect(runId, OWNER);
    const revisionAfterStart = readWorkflowDraft(runDir)!.flowRevision ?? 0;
    await entered.promise;

    await h.service.cancelArchitect(runId, OWNER);
    // Timer must have been cleared on cancel so firing timers cannot flip cancelled -> timed_out.
    expect(h.timers.pending()).toBe(0);
    h.timers.fire();

    gate.resolve();
    await architectSettled(h.service, runId);

    const view = await h.service.view(runId);
    expect(view.phase).toBe('awaiting_architect');
    expect(view.grillStatus).toBe('spec_approved');
    expect(view.architect).toMatchObject({ state: 'cancelled', problems: ['编排已取消'] });
    expect(view.flowRevision).toBe(revisionAfterStart);

    const stored = readWorkflowDraft(runDir)!;
    expect(stored.modelCalls).toBeUndefined();
    expect(readGrillState(runDir)!.status).toBe('spec_approved');
    h.service.dispose();
  });

  it('timeout while worker ignores cancelSignal and returns ok: records timed_out, never succeeded, skips flowChanged/noteModelOk', async () => {
    const gate = deferred();
    const entered = deferred();
    const h = makeService(base, {
      runArchitect: async (input) => {
        entered.resolve();
        await gate.promise;
        const dagPath = join(input.attempt.attemptDir, 'dag.json');
        const notesPath = join(input.attempt.attemptDir, 'architect-notes.md');
        const manifestPath = join(input.attempt.attemptDir, 'manifest.json');
        writeFileSync(dagPath, JSON.stringify({ schemaVersion: 2, runId: input.runId, nodes: DAG_NODES }));
        writeFileSync(notesPath, NOTES);
        writeFileSync(manifestPath, JSON.stringify({ schemaVersion: 1, status: 'ok', summary: 'ok', files: [] }));
        return { status: 'ok', dagPath, notesPath, manifestPath };
      },
    });

    const runId = await createSpecApprovedDraft(h);
    const runDir = join(base, runId);
    const pre = readWorkflowDraft(runDir)!;
    delete pre.modelCalls;
    writeWorkflowDraft(runDir, pre);

    await h.service.startArchitect(runId, OWNER);
    const revisionAfterStart = readWorkflowDraft(runDir)!.flowRevision ?? 0;
    await entered.promise;

    h.timers.fire();
    gate.resolve();
    await architectSettled(h.service, runId);

    const view = await h.service.view(runId);
    expect(view.phase).toBe('awaiting_architect');
    expect(view.grillStatus).toBe('spec_approved');
    expect(view.architect?.state).toBe('timed_out');
    expect(view.failure?.category).toBe('timeout');
    expect(view.flowRevision).toBe(revisionAfterStart);

    const stored = readWorkflowDraft(runDir)!;
    expect(stored.modelCalls?.[MAIN]?.okAt).toBeUndefined();
    expect(readGrillState(runDir)!.status).toBe('spec_approved');
    h.service.dispose();
  });

  it('abandon racing right after hostArchitect succeeded: lock re-read sees abandonedAt, records cancelled and retreats grill', async () => {
    const h = makeService(base, {
      runArchitect: async (input) => {
        const dagPath = join(input.attempt.attemptDir, 'dag.json');
        const notesPath = join(input.attempt.attemptDir, 'architect-notes.md');
        const manifestPath = join(input.attempt.attemptDir, 'manifest.json');
        writeFileSync(dagPath, JSON.stringify({ schemaVersion: 2, runId: input.runId, nodes: DAG_NODES }));
        writeFileSync(notesPath, NOTES);
        writeFileSync(manifestPath, JSON.stringify({ schemaVersion: 1, status: 'ok', summary: 'ok', files: [] }));
        return { status: 'ok', dagPath, notesPath, manifestPath };
      },
      // Simulate another instance/tab marking draft.abandonedAt right as hostArchitect finishes validation
      // (before launchArchitect acquires the draft lock to record outcome).
      loadDag: (path) => {
        const raw = JSON.parse(readFileSync(path, 'utf-8')) as { runId: string; schemaVersion: number; nodes: unknown[] };
        const runDir = join(base, raw.runId);
        const draft = readWorkflowDraft(runDir)!;
        if (!draft.abandonedAt) {
          writeWorkflowDraft(runDir, { ...draft, abandonedAt: '2026-11-05T10:05:00.000Z' });
        }
        return raw;
      },
    });

    const runId = await createSpecApprovedDraft(h);
    const runDir = join(base, runId);
    const pre = readWorkflowDraft(runDir)!;
    delete pre.modelCalls;
    writeWorkflowDraft(runDir, pre);

    await h.service.startArchitect(runId, OWNER);
    const revisionAfterStart = readWorkflowDraft(runDir)!.flowRevision ?? 0;
    await architectSettled(h.service, runId);

    const stored = readWorkflowDraft(runDir)!;
    expect(stored.abandonedAt).toBeTruthy();
    expect(stored.architect?.state).toBe('cancelled');
    expect(stored.architect?.problems).toEqual(['编排已取消']);
    expect(stored.flowRevision ?? 0).toBe(revisionAfterStart);
    expect(stored.modelCalls).toBeUndefined();
    expect(readGrillState(runDir)!.status).toBe('spec_approved');
    h.service.dispose();
  });
});

describe('deleted-draft orphan session cleanup without infinite retry loop', () => {
  it('breaks the loop when clarifier.close fails once on delete and throws not_found on any duplicate close', async () => {
    const h = makeService(base);
    const inner = h.clarify.clarifier;
    let firstAttempt = true;
    const closedOnce = new Set<string>();
    const closeCalls: string[] = [];

    const strictClarifier: DraftClarifier = {
      ...inner,
      close: async (input) => {
        closeCalls.push(input.sessionId);
        if (firstAttempt) {
          firstAttempt = false;
          throw new Error('transient_close_error');
        }
        if (closedOnce.has(input.sessionId)) {
          throw new Error('not_found');
        }
        closedOnce.add(input.sessionId);
        await inner.close(input);
      },
    };

    const service = new WorkflowDraftService({ ...h.deps, clarifier: strictClarifier });
    const { runId } = await service.create(OWNER, { goal: 'stale draft delete' });
    const runDir = join(base, runId);
    h.advance(31 * 24 * 60 * 60_000);

    await service.delete(runId, OWNER);
    // First delete attempt failed closing sess-1 -> dir kept and recorded in orphanSessions.
    expect(existsSync(runDir)).toBe(true);
    expect(readWorkflowDraft(runDir)).toMatchObject({
      deletedAt: expect.any(String),
      orphanSessions: [{ sessionId: 'sess-1' }],
    });
    expect(closeCalls).toEqual(['sess-1']);

    // Next sweep: retryOrphanCloses closes sess-1 once, remembers it closed, strips it from the deleted draft,
    // and interruptedDeletes -> finishDelete removes the directory without triggering not_found loop.
    await service.sweepIdleClarify();
    expect(existsSync(runDir)).toBe(false);
    expect(closeCalls).toEqual(['sess-1', 'sess-1']);

    // Subsequent sweep does no redundant closes.
    await service.sweepIdleClarify();
    expect(closeCalls).toEqual(['sess-1', 'sess-1']);
    service.dispose();
  });

  it('abandoned draft with failed close then deleted: sweep closes orphan once, removes dir, never loops', async () => {
    const h = makeService(base);
    const inner = h.clarify.clarifier;
    let failClose = true;
    const closedOnce = new Set<string>();
    const closeCalls: string[] = [];

    const strictClarifier: DraftClarifier = {
      ...inner,
      close: async (input) => {
        closeCalls.push(input.sessionId);
        if (failClose) throw new Error('ipc_unavailable');
        if (closedOnce.has(input.sessionId)) throw new Error('not_found');
        closedOnce.add(input.sessionId);
        await inner.close(input);
      },
    };

    const service = new WorkflowDraftService({ ...h.deps, clarifier: strictClarifier });
    const { runId } = await service.create(OWNER, { goal: 'abandon then delete' });
    const runDir = join(base, runId);

    await service.abandon(runId, OWNER);
    await service.delete(runId, OWNER);
    expect(existsSync(runDir)).toBe(true);
    expect(readWorkflowDraft(runDir)!.deletedAt).toBeTruthy();
    expect(readWorkflowDraft(runDir)!.orphanSessions?.map((s) => s.sessionId)).toEqual(['sess-1']);

    failClose = false;
    closeCalls.length = 0;

    await service.sweepIdleClarify();
    expect(existsSync(runDir)).toBe(false);
    expect(closeCalls).toEqual(['sess-1']);

    await service.sweepIdleClarify();
    expect(closeCalls).toEqual(['sess-1']);
    service.dispose();
  });

  it('prunes closed orphan from a deleted draft while preserving updatedAt and remaining unclosed orphans', async () => {
    const h = makeService(base);
    const inner = h.clarify.clarifier;
    const blocked = new Set<string>(['sess-1', 'sess-extra']);
    const closedOnce = new Set<string>();

    const selectiveClarifier: DraftClarifier = {
      ...inner,
      close: async (input) => {
        if (blocked.has(input.sessionId)) throw new Error('still_busy');
        if (closedOnce.has(input.sessionId)) throw new Error('not_found');
        closedOnce.add(input.sessionId);
        await inner.close(input);
      },
    };

    const service = new WorkflowDraftService({ ...h.deps, clarifier: selectiveClarifier });
    const { runId } = await service.create(OWNER, { goal: 'two orphans' });
    const runDir = join(base, runId);
    const initial = readWorkflowDraft(runDir)!;
    writeWorkflowDraft(runDir, {
      ...initial,
      orphanSessions: [{ sessionId: 'sess-extra' }],
    });

    h.advance(31 * 24 * 60 * 60_000);
    await service.delete(runId, OWNER);
    const updatedAtAfterDelete = readWorkflowDraft(runDir)!.updatedAt;

    // Allow sess-1 to close, keep sess-extra failing.
    blocked.delete('sess-1');
    h.advance(5 * 60_000);
    await service.sweepIdleClarify();

    expect(existsSync(runDir)).toBe(true);
    const mid = readWorkflowDraft(runDir)!;
    expect(mid.orphanSessions).toEqual([{ sessionId: 'sess-extra' }]);
    expect(mid.clarify.sessionId).toBeUndefined();
    expect(mid.updatedAt).toBe(updatedAtAfterDelete);

    // Now allow sess-extra to close -> directory is removed without re-closing sess-1.
    blocked.delete('sess-extra');
    await service.sweepIdleClarify();
    expect(existsSync(runDir)).toBe(false);
    expect([...closedOnce].sort()).toEqual(['sess-1', 'sess-extra']);
    service.dispose();
  });
});

describe('bounded memory cleanup and idempotent dispose()', () => {
  it('caps in-memory orphan retries at WORKFLOW_DRAFT_MAX_MEMORY_ORPHANS, evicting oldest while retaining active/pending-delete items', async () => {
    const h = makeService(base);
    const inner = h.clarify.clarifier;
    let failClose = true;
    const retriedOnRecovery: string[] = [];

    const clarifier: DraftClarifier = {
      ...inner,
      close: async (input) => {
        if (failClose) throw new Error('close_down');
        retriedOnRecovery.push(input.sessionId);
        await inner.close(input);
      },
    };

    const service = new WorkflowDraftService({ ...h.deps, clarifier });
    // Feed 540 distinct orphan sessions into the service via a staging draft in batches of 20.
    const { runId: stagingId } = await service.create(OWNER, { goal: 'staging' });
    const stagingDir = join(base, stagingId);
    const totalOrphans = WORKFLOW_DRAFT_MAX_MEMORY_ORPHANS + 28; // 540 > 512
    const allOrphanIds = Array.from({ length: totalOrphans }, (_, i) => `orphan-${String(i).padStart(4, '0')}`);

    for (let offset = 0; offset < allOrphanIds.length; offset += 20) {
      const batch = allOrphanIds.slice(offset, offset + 20).map((sessionId) => ({ sessionId }));
      const draft = readWorkflowDraft(stagingDir)!;
      writeWorkflowDraft(stagingDir, { ...draft, orphanSessions: batch });
      await service.sweepIdleClarify();
    }
    // Clear disk orphanSessions on staging draft so only in-memory orphans remain for the 540 synthetic ids.
    const cleanedStaging = readWorkflowDraft(stagingDir)!;
    delete cleanedStaging.orphanSessions;
    writeWorkflowDraft(stagingDir, cleanedStaging);

    // Also create a pending-delete draft whose session close initially fails — it must not be lost.
    const { runId: deletingId } = await service.create(OWNER, { goal: 'must-delete' });
    const deletingDir = join(base, deletingId);
    const deletingSessionId = readWorkflowDraft(deletingDir)!.clarify.sessionId!;
    h.advance(31 * 24 * 60 * 60_000);
    await service.delete(deletingId, OWNER);
    expect(existsSync(deletingDir)).toBe(true);

    // Recover close and sweep: in-memory retries must be bounded to 512 (oldest evicted),
    // newest orphans and the pending-delete draft's session must be closed and directory removed.
    failClose = false;
    await service.sweepIdleClarify();

    expect(retriedOnRecovery.length).toBeLessThanOrEqual(WORKFLOW_DRAFT_MAX_MEMORY_ORPHANS);
    expect(retriedOnRecovery).toContain(deletingSessionId);
    expect(retriedOnRecovery).toContain(allOrphanIds.at(-1)!);
    expect(retriedOnRecovery).not.toContain(allOrphanIds[0]!);
    expect(retriedOnRecovery).not.toContain(allOrphanIds[27]!);
    expect(existsSync(deletingDir)).toBe(false);
    service.dispose();
  });

  it('sweepIdleClarify prunes expired offeredProjects entries while keeping unexpired ones', async () => {
    let clock = Date.parse('2026-11-05T10:00:00.000Z');
    let liveCandidates: WorkflowDraftProjectCandidate[] = [
      { path: '/work/repo-old', name: 'repo-old', type: 'repo' },
    ];
    const h = makeService(base, {
      now: () => new Date(clock),
      projects: {
        defaultDir: () => undefined,
        candidates: () => liveCandidates,
      },
    });

    // t = 0: offer /work/repo-old
    expect(h.service.projectOptions()).toEqual({ kind: 'pick', candidates: liveCandidates });

    // t = 30m: offer /work/repo-fresh
    clock += 30 * 60_000;
    liveCandidates = [{ path: '/work/repo-fresh', name: 'repo-fresh', type: 'repo' }];
    expect(h.service.projectOptions()).toEqual({ kind: 'pick', candidates: liveCandidates });

    // t = 61m: /work/repo-old expired (>= TTL), /work/repo-fresh still fresh (31m < TTL).
    // Empty live scan so chooseProject relies exclusively on offeredProjects cache.
    clock += DRAFT_PROJECT_OFFER_TTL_MS - 29 * 60_000;
    liveCandidates = [];

    await h.service.sweepIdleClarify();

    // Unexpired offer still works without a fresh scan match.
    const freshDraft = await h.service.create(OWNER, { goal: 'fresh', project: '/work/repo-fresh' });
    expect(freshDraft.project?.dir).toBe('/work/repo-fresh');

    // Roll clock back to t = 10m: if sweepIdleClarify had NOT deleted /work/repo-old from offeredProjects,
    // (clock - 0) < TTL would still match. Because it WAS pruned, create must reject with project_not_allowed.
    clock = Date.parse('2026-11-05T10:10:00.000Z');
    expect(await errorCode(h.service.create(OWNER, { goal: 'old', project: '/work/repo-old' }))).toBe('project_not_allowed');
    h.service.dispose();
  });

  it('dispose() is idempotent, aborts all active Architect tasks and clears timers and in-memory caches', async () => {
    let liveCandidates: WorkflowDraftProjectCandidate[] = [
      { path: '/work/repo-disposable', name: 'repo-disposable', type: 'repo' },
    ];
    const lateCreateGate = deferred<{ ok: true; headlessId: string; sessionId: string }>();
    const closeAttempts: string[] = [];
    let failClose = true;

    const clarify = fakeClarifier();
    const innerClarifier = clarify.clarifier;
    let firstCreate = true;

    const h = makeService(base, {
      projects: {
        defaultDir: () => undefined,
        candidates: () => liveCandidates,
      },
      clarifier: {
        ...innerClarifier,
        create: async (input) => {
          if (firstCreate) {
            firstCreate = false;
            return lateCreateGate.promise;
          }
          return innerClarifier.create(input);
        },
        close: async (input) => {
          closeAttempts.push(input.sessionId);
          if (failClose) throw new Error('close_failed');
          await innerClarifier.close(input);
        },
      },
    });
    h.architect.mode = 'hang';

    // 1. Seed offeredProjects cache.
    expect(h.service.projectOptions()).toEqual({ kind: 'pick', candidates: liveCandidates });

    // 2. Seed an in-memory-only orphan via timed-out create whose late resolution fails to close.
    const creatingLate = h.service.create(OWNER, { goal: 'late orphan', project: '/work/repo-disposable' });
    // Wait a tick for create() to enter bounded() timer.
    await new Promise((r) => setTimeout(r, 15));
    h.timers.fire();
    await creatingLate;
    lateCreateGate.resolve({ ok: true, headlessId: 'hl_late_orphan', sessionId: 'sess-late-orphan' });
    await new Promise((r) => setTimeout(r, 20));
    expect(closeAttempts).toContain('sess-late-orphan');

    // 3. Start two concurrent hanging Architect tasks.
    const runA = await (async () => {
      const v = await h.service.create(OWNER, { goal: 'run A', project: '/work/repo-disposable' });
      clarify.reply(specBlock());
      await h.service.finalizeSpec(v.runId, OWNER, {});
      await h.service.approveSpec(v.runId, OWNER);
      await h.service.startArchitect(v.runId, OWNER);
      return v.runId;
    })();
    const runB = await (async () => {
      const v = await h.service.create(OWNER, { goal: 'run B', project: '/work/repo-disposable' });
      clarify.reply(specBlock());
      await h.service.finalizeSpec(v.runId, OWNER, {});
      await h.service.approveSpec(v.runId, OWNER);
      await h.service.startArchitect(v.runId, OWNER);
      return v.runId;
    })();

    // Ensure both Architect tasks registered timers and entered runArchitect.
    await new Promise((r) => setTimeout(r, 25));
    expect(h.timers.pending()).toBeGreaterThanOrEqual(2);
    expect(h.architect.calls.length).toBe(2);
    const signals = h.architect.calls.map((c) => c.cancelSignal!);
    expect(signals.every((s) => !s.aborted)).toBe(true);

    // Clear live scan so post-dispose project check proves offeredProjects was cleared.
    liveCandidates = [];

    // Dispose twice to verify idempotency.
    h.service.dispose();
    h.service.dispose();

    // All active Architect tasks aborted and timeout timers cancelled.
    expect(signals.every((s) => s.aborted)).toBe(true);
    expect(h.timers.pending()).toBe(0);

    await architectSettled(h.service, runA);
    await architectSettled(h.service, runB);
    expect((await h.service.view(runA)).architect?.state).toBe('cancelled');
    expect((await h.service.view(runB)).architect?.state).toBe('cancelled');
    expect((await h.service.view(runA)).grillStatus).toBe('spec_approved');
    expect((await h.service.view(runB)).grillStatus).toBe('spec_approved');

    // offeredProjects cleared.
    expect(await errorCode(h.service.create(OWNER, { goal: 'after dispose', project: '/work/repo-disposable' }))).toBe('project_not_allowed');

    // In-memory-only orphan cleared (sweepIdleClarify does not retry sess-late-orphan).
    failClose = false;
    closeAttempts.length = 0;
    await h.service.sweepIdleClarify();
    expect(closeAttempts).not.toContain('sess-late-orphan');
  });
});
