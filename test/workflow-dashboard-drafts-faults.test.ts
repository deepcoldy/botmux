/**
 * Dashboard workflow drafts: a draft.json write that fails (design 2026-11-03
 * workflow-dashboard-orchestration §4.4, §9). The store's writer is wrapped
 * to refuse chosen records; everything else is the real service.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const fault = vi.hoisted(() => ({ refuse: (_record: any) => false }));
const atomicFault = vi.hoisted(() => ({
  intercept: undefined as undefined | ((path: string, content: unknown, write: () => void) => void),
}));
const grillFault = vi.hoisted(() => ({
  onRead: undefined as undefined | ((runDir: string, state: import('../src/workflows/v3/grill-state.js').GrillState | undefined) => import('../src/workflows/v3/grill-state.js').GrillState | undefined),
}));
vi.mock('../src/workflows/v3/grill-state.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/workflows/v3/grill-state.js')>();
  return {
    ...actual,
    readGrillState: (runDir: string) => {
      const state = actual.readGrillState(runDir);
      return grillFault.onRead ? grillFault.onRead(runDir, state) : state;
    },
  };
});
vi.mock('../src/utils/atomic-write.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/utils/atomic-write.js')>();
  return {
    ...actual,
    atomicWriteFileSync: (path: string, content: any, opts: any) => {
      const write = () => actual.atomicWriteFileSync(path, content, opts);
      if (atomicFault.intercept) atomicFault.intercept(path, content, write);
      else write();
    },
  };
});
vi.mock('../src/workflows/v3/draft-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/workflows/v3/draft-store.js')>();
  return {
    ...actual,
    writeWorkflowDraft: (runDir: string, record: any) => {
      if (fault.refuse(record)) throw new Error('injected draft.json write failure');
      return actual.writeWorkflowDraft(runDir, record);
    },
  };
});

import { readWorkflowDraft, withWorkflowDraftLock, WorkflowDraftBusyError } from '../src/workflows/v3/draft-store.js';
import { readGrillState } from '../src/workflows/v3/grill-state.js';
import { HostGuardError, withHostMutationLockSync } from '../src/workflows/v3/host.js';
import { MAIN, OWNER, SKETCHES, architectSettled, makeService, specMarkdown } from './helpers/workflow-draft-fakes.js';

let base: string;
beforeEach(() => { base = mkdtempSync(join(tmpdir(), 'wf-drafts-faults-')); });
afterEach(() => {
  fault.refuse = () => false;
  atomicFault.intercept = undefined;
  grillFault.onRead = undefined;
  rmSync(base, { recursive: true, force: true });
});

async function readyForSwap(h: ReturnType<typeof makeService>): Promise<string> {
  const view = await h.service.create(OWNER, { goal: 'g' });
  h.clarify.reply(`够了\n<botmux-spec>\n${specMarkdown(SKETCHES)}\n</botmux-spec>`);
  await h.service.finalizeSpec(view.runId, OWNER, {});
  await h.service.approveSpec(view.runId, OWNER);
  await h.service.startArchitect(view.runId, OWNER);
  await architectSettled(h.service, view.runId);
  return view.runId;
}

it('an Architect outcome whose details cannot be recorded is recorded without them', async () => {
  const h = makeService(base, { runArchitect: async () => { throw new Error('BOOM details'); } });
  const view = await h.service.create(OWNER, { goal: 'g' });
  h.clarify.reply(`够了\n<botmux-spec>\n${specMarkdown(SKETCHES)}\n</botmux-spec>`);
  await h.service.finalizeSpec(view.runId, OWNER, {});
  await h.service.approveSpec(view.runId, OWNER);
  fault.refuse = (record) => (record.architect?.problems ?? []).some((problem: string) => problem.includes('BOOM'));
  await h.service.startArchitect(view.runId, OWNER);
  await architectSettled(h.service, view.runId);
  const architect = readWorkflowDraft(join(base, view.runId))!.architect!;
  expect(architect.state).toBe('failed');
  expect(architect.problems).toEqual(['编排失败，详细原因没能记录']);
  expect((await h.service.view(view.runId)).phase).toBe('awaiting_architect');
});

it('换 Bot 时 draft.json 写失败会恢复原 DAG，磁盘草稿版本不变', async () => {
  const h = makeService(base);
  const view = await h.service.create(OWNER, { goal: 'g' });
  h.clarify.reply(`够了\n<botmux-spec>\n${specMarkdown(SKETCHES)}\n</botmux-spec>`);
  await h.service.finalizeSpec(view.runId, OWNER, {});
  await h.service.approveSpec(view.runId, OWNER);
  await h.service.startArchitect(view.runId, OWNER);
  await architectSettled(h.service, view.runId);

  const runDir = join(base, view.runId);
  const dagPath = readGrillState(runDir)!.dagPath!;
  const dagBefore = readFileSync(dagPath, 'utf8');
  const draftBefore = readWorkflowDraft(runDir)!;
  fault.refuse = (record) => !!record.nodeBots && Object.hasOwn(record.nodeBots, 'write');
  let sawRollback = false;
  let rollbackExcludedWriters = false;
  let rollbackExcludedHostWriters = false;
  atomicFault.intercept = (path, content, write) => {
    if (path !== dagPath || content !== dagBefore || sawRollback) {
      write();
      return;
    }
    sawRollback = true;
    try {
      withWorkflowDraftLock(runDir, view.runId, () => {});
    } catch (error) {
      if (!(error instanceof WorkflowDraftBusyError)) throw error;
      rollbackExcludedWriters = true;
    }
    try {
      withHostMutationLockSync(runDir, () => {});
    } catch (error) {
      if (!(error instanceof HostGuardError)) throw error;
      rollbackExcludedHostWriters = true;
    }
    write();
  };

  await expect(h.service.setNodeBot(view.runId, OWNER, 'write', { larkAppId: MAIN }))
    .rejects.toThrow('injected draft.json write failure');
  expect(sawRollback).toBe(true);
  expect(rollbackExcludedWriters).toBe(true);
  expect(rollbackExcludedHostWriters).toBe(true);
  expect(readFileSync(dagPath, 'utf8')).toBe(dagBefore);
  const draftAfter = readWorkflowDraft(runDir)!;
  expect(draftAfter.version).toBe(draftBefore.version);
  expect(draftAfter.flowRevision).toBe(draftBefore.flowRevision);
  expect(draftAfter.nodeBots).toBeUndefined();
});

it('锁后重读混入另一草稿的 grill 时，A/B 的 DAG 与版本均不变', async () => {
  const h = makeService(base);
  const runA = await readyForSwap(h);
  const runB = await readyForSwap(h);
  const runDirA = join(base, runA);
  const runDirB = join(base, runB);
  const dagPathA = readGrillState(runDirA)!.dagPath!;
  const dagPathB = readGrillState(runDirB)!.dagPath!;
  const dagBeforeA = readFileSync(dagPathA, 'utf8');
  const dagBeforeB = readFileSync(dagPathB, 'utf8');
  const draftBeforeA = readWorkflowDraft(runDirA)!;
  const draftBeforeB = readWorkflowDraft(runDirB)!;
  const stateB = readGrillState(runDirB)!;

  let readsA = 0;
  grillFault.onRead = (runDir, state) => {
    if (runDir !== runDirA) return state;
    readsA += 1;
    return readsA === 2 ? stateB : state;
  };
  let outcome = 'ok';
  try {
    await h.service.setNodeBot(runA, OWNER, 'write', { larkAppId: MAIN });
  } catch (error) {
    outcome = (error as { code?: string }).code ?? (error instanceof Error ? error.name : String(error));
  } finally {
    grillFault.onRead = undefined;
  }

  expect(readsA).toBeGreaterThanOrEqual(2);
  expect(readFileSync(dagPathA, 'utf8')).toBe(dagBeforeA);
  expect(readFileSync(dagPathB, 'utf8')).toBe(dagBeforeB);
  expect(readWorkflowDraft(runDirA)?.version).toBe(draftBeforeA.version);
  expect(readWorkflowDraft(runDirB)?.version).toBe(draftBeforeB.version);
  expect(outcome).toBe('unknown_draft');
});
