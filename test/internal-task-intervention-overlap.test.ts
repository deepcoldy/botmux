import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { InternalTaskControl, type InternalTaskCaller } from '../src/core/internal-task-control.js';
import { InternalAgentRegistry, type InternalAgentProfile } from '../src/services/internal-agent-registry.js';
import { InternalTaskRuntimeStore } from '../src/core/internal-task-runtime-store.js';
import { atomicWriteFileSync } from '../src/utils/atomic-write.js';
import type { InternalTaskEnvelope } from '../src/services/internal-task-protocol.js';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const profile: InternalAgentProfile = { appId: 'cli_worker', name: 'Worker', hostId: 'local', enabled: true, domains: ['code'], responsibilities: 'coding', models: ['model'], tools: ['git'], skills: [], taskTypes: ['execute'], inputContract: 'json', outputContract: 'json', originalUserAuth: true };
const caller: InternalTaskCaller = { appId: 'cli_main', sessionId: 'session', turnId: 'turn', userOpenId: 'ou_user', chatId: 'oc_chat', rootId: 'om_root', messageId: 'om_message' };
const spec = { taskId: 'task', dependencies: [], requirement: { domains: ['code'], tools: ['git'], skills: [], taskType: 'execute', originalUserAuth: true }, instruction: 'write', input: { resource: 'repo' }, acceptance: ['receipt'], operationKey: 'repo:commit:business-request-1' };

function fx() {
  const dir = mkdtempSync(join(tmpdir(), 'internal-f12-')); dirs.push(dir);
  const registry = new InternalAgentRegistry([profile], { hostId: 'local', isLocalApp: () => true });
  registry.observe(profile.appId, { observedAt: Date.now(), expiresAt: Date.now() + 60_000, online: true, running: 0, capacity: 1 });
  const runtime = new InternalTaskRuntimeStore(dir, 'cli_main');
  const control = new InternalTaskControl(dir, 'cli_main', registry, runtime);
  return { dir, registry, runtime, control };
}

let eventSeq = 0;
function resultEnv(parent: string, rev: number, attempt: number, outcome: 'completed' | 'failed', sideEffect: 'none' | 'confirmed' | 'unknown', evidence: string[]): InternalTaskEnvelope {
  eventSeq += 1;
  return { version: 1, eventId: `ev-${eventSeq}-${rev}-${attempt}-${outcome}-${sideEffect}`, kind: 'RESULT', taskId: 'task', parentTaskId: parent, attempt, planRevision: rev, seq: 1, sourceAppId: 'cli_worker', targetAppId: 'cli_main', executionChatId: 'oc_chat', executionRootId: 'om_root', payload: { outcome, evidence, output: 'x', sideEffect } };
}

function findParentRecord(dir: string, parentTaskId: string): string {
  const base = join(dir, 'internal-task-control-v1');
  const walk = (d: string): string | undefined => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const full = join(d, entry.name);
      if (entry.isDirectory()) { const hit = walk(full); if (hit) return hit; }
      else if (entry.name.endsWith('.json')) {
        try { if (JSON.parse(readFileSync(full, 'utf8')).parentTaskId === parentTaskId) return full; } catch { /* ignore */ }
      }
    }
    return undefined;
  };
  const found = walk(base);
  if (!found) throw new Error('parent record not found');
  return found;
}

describe('F1 stale acknowledge-block does not wedge the parent control plane', () => {
  it('late ack after a concurrent resume is idempotent and survives a fresh-control restart', () => {
    const { dir, registry, control, runtime } = fx();
    const p = (control.execute(caller, { action: 'plan', revision: 1, tasks: [spec] }) as { parentTaskId: string }).parentTaskId;
    const blockId = 'a'.repeat(64);
    runtime.transition({ kind: 'block', eventId: 'b1', parentTaskId: p, planRevision: 1, taskId: 'task', attempt: 1, blockId, reason: 'confirmation_needed', request: {}, receivedAt: 1 });
    runtime.transition({ kind: 'resume_block', eventId: 'r1', parentTaskId: p, planRevision: 1, taskId: 'task', attempt: 1, blockId });
    // The stale ack must not throw and must not leave a poison pending.
    expect(() => control.execute(caller, { action: 'acknowledge-block', parentTaskId: p, taskId: 'task', blockId, requestId: 'c'.repeat(64) })).not.toThrow();

    // Simulate a daemon restart with a brand-new control/runtime handle.
    const restarted = new InternalTaskControl(dir, 'cli_main', registry, new InternalTaskRuntimeStore(dir, 'cli_main'));
    const status = restarted.execute(caller, { action: 'status', parentTaskId: p }) as { state: unknown; deadPending: unknown[] };
    expect(status.state).toBeTruthy();
    expect(status.deadPending).toEqual([]);
    expect(() => restarted.execute(caller, { action: 'cancel', parentTaskId: p, requestId: 'd'.repeat(64) })).not.toThrow();
    // A subsequent plan/retry path remains reachable.
    const afterCancel = restarted.execute(caller, { action: 'status', parentTaskId: p }) as { state: { phase: string } };
    expect(afterCancel.state.phase).toBe('cancelled');
  });

  it('quarantines a deterministically unapplicable pending for audit without blocking status', () => {
    const { dir, control } = fx();
    const p = (control.execute(caller, { action: 'plan', revision: 1, tasks: [spec] }) as { parentTaskId: string }).parentTaskId;
    // Rewrite the durable parent record with a pending event the pure reducer rejects.
    const path = findParentRecord(dir, p);
    const record = JSON.parse(readFileSync(path, 'utf8'));
    record.pending = { kind: 'resolve_result', eventId: 'poison-1', parentTaskId: p, planRevision: 1, taskId: 'ghost', attempt: 1, result: { evidence: ['e'], output: null, sideEffect: 'none' } };
    atomicWriteFileSync(path, JSON.stringify(record), { durable: true, mode: 0o600, followTargetSymlink: false });

    const status = control.execute(caller, { action: 'status', parentTaskId: p }) as { deadPending: Array<{ error: string }> };
    expect(status.deadPending).toHaveLength(1);
    expect(status.deadPending[0]?.error).toContain('stale result');
    // The poison is cleared from pending and the parent remains operable.
    expect(() => control.execute(caller, { action: 'cancel', parentTaskId: p, requestId: 'e'.repeat(64) })).not.toThrow();
  });
});

describe('F2 barrier release aggregates the whole operation ledger', () => {
  it('releases a barrier-wedged current task when the old execution proves failed-no-effect', () => {
    const { runtime, control } = fx();
    const p = (control.execute(caller, { action: 'plan', revision: 1, tasks: [spec] }) as { parentTaskId: string }).parentTaskId;
    runtime.bindExecutionRoute(p, 'task', 1, 1, { producerId: 'cli_worker', chatId: 'oc_chat', rootId: 'om_root' });
    // Contract change while rev1 is in flight -> barrier wedges rev2 unknown.
    control.execute(caller, { action: 'plan', revision: 2, tasks: [{ ...spec, input: { resource: 'repo-v2' } }] });
    expect(runtime.snapshot(p)?.tasks.task).toMatchObject({ status: 'failed' });
    expect(runtime.snapshot(p)?.replayBarriers).toContain('task');

    // Late rev1 terminal fact: failed + sideEffect none + evidence.
    const outcome = runtime.acceptReport(resultEnv(p, 1, 1, 'failed', 'none', ['query-only receipt']), 'a'.repeat(64));
    expect(outcome).toBe('processed');

    const state = runtime.snapshot(p)!;
    expect(state.tasks.task.status).toBe('offered');
    expect(state.tasks.task.executionRevision).toBe(2);
    expect(runtime.pendingActions(p).some(a => a.kind === 'offer' && a.planRevision === 2)).toBe(true);
    // A fresh offer re-protects the new execution with a barrier.
    expect(state.replayBarriers).toContain('task');
  });

  it('does not release when the old execution proves a confirmed write', () => {
    const { runtime, control } = fx();
    const p = (control.execute(caller, { action: 'plan', revision: 1, tasks: [spec] }) as { parentTaskId: string }).parentTaskId;
    runtime.bindExecutionRoute(p, 'task', 1, 1, { producerId: 'cli_worker', chatId: 'oc_chat', rootId: 'om_root' });
    control.execute(caller, { action: 'plan', revision: 2, tasks: [{ ...spec, input: { resource: 'repo-v2' } }] });
    runtime.acceptReport(resultEnv(p, 1, 1, 'completed', 'confirmed', ['write receipt']), 'b'.repeat(64));
    const state = runtime.snapshot(p)!;
    expect(state.replayBarriers).toContain('task');
    expect(state.tasks.task.status).toBe('failed');
    expect(runtime.pendingActions(p).some(a => a.kind === 'offer')).toBe(false);
  });

  it('does not release on an unknown-side-effect fact', () => {
    const { runtime, control } = fx();
    const p = (control.execute(caller, { action: 'plan', revision: 1, tasks: [spec] }) as { parentTaskId: string }).parentTaskId;
    runtime.bindExecutionRoute(p, 'task', 1, 1, { producerId: 'cli_worker', chatId: 'oc_chat', rootId: 'om_root' });
    control.execute(caller, { action: 'plan', revision: 2, tasks: [{ ...spec, input: { resource: 'repo-v2' } }] });
    runtime.acceptReport(resultEnv(p, 1, 1, 'failed', 'unknown', []), 'c'.repeat(64));
    const state = runtime.snapshot(p)!;
    expect(state.replayBarriers).toContain('task');
    expect(runtime.pendingActions(p).some(a => a.kind === 'offer')).toBe(false);
  });
});
