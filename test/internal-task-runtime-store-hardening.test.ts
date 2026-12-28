import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { InternalTaskRuntimeStore } from '../src/core/internal-task-runtime-store.js';
import { internalTaskEventKey, type InternalTaskEnvelope } from '../src/services/internal-task-protocol.js';
import type { TaskContract } from '../src/core/internal-task-state.js';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

function makeTempDir(prefix = 'internal-runtime-hardening-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function makeContract(over: Partial<TaskContract> = {}): TaskContract {
  return {
    taskId: 'task-a',
    operationId: 'op:business:1',
    dependencies: [],
    inputDigest: 'input-digest-1',
    contractDigest: 'contract-digest-1',
    producerId: 'worker-1',
    ...over,
  };
}

function makeEnvelope(over: Partial<InternalTaskEnvelope> = {}): InternalTaskEnvelope {
  return {
    version: 1,
    eventId: 'evt-1',
    kind: 'RESULT',
    taskId: 'task-a',
    parentTaskId: 'parent-1',
    attempt: 1,
    planRevision: 1,
    seq: 1,
    sourceAppId: 'worker-1',
    targetAppId: 'main',
    executionChatId: 'chat-1',
    executionRootId: 'root-1',
    payload: {
      outcome: 'completed',
      evidence: ['receipt-1'],
      output: 'ok',
      sideEffect: 'none',
    },
    ...over,
  };
}

function parentDocPath(dataDir: string, receiverAppId: string, parentTaskId: string): string {
  return join(dataDir, 'internal-task-runtime-v1', sha256(receiverAppId), `${sha256(parentTaskId)}.json`);
}

function operationClaimPath(dataDir: string, receiverAppId: string, operationId: string): string {
  return join(dataDir, 'internal-task-runtime-v1', sha256(receiverAppId), 'operations', `${sha256(operationId)}.json`);
}

function setupSingleTask(receiverAppId = 'main', parentTaskId = 'parent-1', contract = makeContract()) {
  const dir = makeTempDir();
  const store = new InternalTaskRuntimeStore(dir, receiverAppId);
  store.transition({
    kind: 'plan',
    eventId: 'plan-1',
    parentTaskId,
    planRevision: 1,
    tasks: [contract],
  });
  store.bindExecutionRoute(parentTaskId, contract.taskId, 1, 1, {
    producerId: contract.producerId,
    chatId: 'chat-1',
    rootId: 'root-1',
  });
  return { dir, store, contract };
}

describe('symlink, directory, non-regular file, and size hardening', () => {
  it('refuses a dangling symlink at parent document path instead of resetting authority to version 0', () => {
    const { dir, store } = setupSingleTask();
    const docPath = parentDocPath(dir, 'main', 'parent-1');
    const danglingTarget = join(dir, 'non-existent-target.json');

    unlinkSync(docPath);
    symlinkSync(danglingTarget, docPath);

    expect(() => store.snapshot('parent-1')).toThrow(/symlink/i);
    expect(() => store.pendingActions('parent-1')).toThrow(/symlink/i);
    expect(() => store.transition({
      kind: 'plan',
      eventId: 'plan-reset',
      parentTaskId: 'parent-1',
      planRevision: 1,
      tasks: [makeContract({ operationId: 'op:fresh' })],
    })).toThrow(/symlink/i);
    // Dangling symlink must remain untouched rather than overwritten with a blank v0 document.
    expect(lstatSync(docPath).isSymbolicLink()).toBe(true);
  });

  it('refuses a symlink pointing to an external valid JSON document for both reads and transitions', () => {
    const { dir, store } = setupSingleTask();
    const docPath = parentDocPath(dir, 'main', 'parent-1');
    const externalDir = makeTempDir('internal-runtime-external-');
    const externalFile = join(externalDir, 'external-parent.json');
    const originalBytes = readFileSync(docPath, 'utf8');
    writeFileSync(externalFile, originalBytes, 'utf8');

    unlinkSync(docPath);
    symlinkSync(externalFile, docPath);

    expect(() => store.snapshot('parent-1')).toThrow(/symlink/i);
    expect(() => store.transition({
      kind: 'park',
      eventId: 'park-via-symlink',
      parentTaskId: 'parent-1',
      planRevision: 1,
    })).toThrow(/symlink/i);
    expect(readFileSync(externalFile, 'utf8')).toBe(originalBytes);
    expect(lstatSync(docPath).isSymbolicLink()).toBe(true);
  });

  it('blocks dangling and external symlinks on operations/<hash>.json write barrier in check and claim', () => {
    const { dir, store, contract } = setupSingleTask();
    const offer1 = store.pendingActions('parent-1').find(a => a.kind === 'offer')!;
    store.claimOperation(offer1);

    // Prepare a second parent targeting the same business operation.
    store.transition({
      kind: 'plan',
      eventId: 'plan-p2',
      parentTaskId: 'parent-2',
      planRevision: 1,
      tasks: [makeContract({ taskId: 'task-b', operationId: contract.operationId })],
    });
    const offer2 = store.pendingActions('parent-2').find(a => a.kind === 'offer')!;

    const barrierPath = operationClaimPath(dir, 'main', contract.operationId);
    const danglingTarget = join(dir, 'missing-barrier.json');
    unlinkSync(barrierPath);
    symlinkSync(danglingTarget, barrierPath);

    expect(() => store.checkOperationClaim(offer2)).toThrow(/symlink/i);
    expect(() => store.claimOperation(offer2)).toThrow(/symlink/i);
    expect(lstatSync(barrierPath).isSymbolicLink()).toBe(true);

    // Replace with a symlink to a valid external barrier file; still must reject.
    const externalBarrier = join(makeTempDir('internal-barrier-ext-'), 'barrier.json');
    writeFileSync(externalBarrier, JSON.stringify({
      format: 1,
      operationId: contract.operationId,
      claims: [{ parentTaskId: 'parent-1', taskId: 'task-a', revision: 1, attempt: 1, producerId: 'worker-1' }],
    }));
    unlinkSync(barrierPath);
    symlinkSync(externalBarrier, barrierPath);

    expect(() => store.checkOperationClaim(offer2)).toThrow(/symlink/i);
    expect(() => store.claimOperation(offer2)).toThrow(/symlink/i);
  });

  it('rejects symlinked store root, receiver directory, and dangling operations directory', () => {
    const dir = makeTempDir();
    const externalDir = makeTempDir('internal-symlink-root-');
    symlinkSync(externalDir, join(dir, 'internal-task-runtime-v1'));
    expect(() => new InternalTaskRuntimeStore(dir, 'main')).toThrow(/symlink/i);

    const dir2 = makeTempDir();
    const root2 = join(dir2, 'internal-task-runtime-v1');
    mkdirSync(root2, { recursive: true });
    symlinkSync(externalDir, join(root2, sha256('main')));
    expect(() => new InternalTaskRuntimeStore(dir2, 'main')).toThrow(/symlink/i);

    // Dangling symlink at operations subdirectory must throw even on checkOperationClaim (reserve=false).
    const { dir: dir3, store } = setupSingleTask();
    const opsDir = join(dir3, 'internal-task-runtime-v1', sha256('main'), 'operations');
    symlinkSync(join(dir3, 'dangling-ops-target'), opsDir);
    const offer = store.pendingActions('parent-1').find(a => a.kind === 'offer')!;

    expect(() => store.checkOperationClaim(offer)).toThrow(/symlink/i);
    expect(() => store.claimOperation(offer)).toThrow(/symlink/i);
  });

  it('isolates symlinks, oversized files, and POSIX FIFOs in listReadyParents without blocking or leaking', () => {
    const { dir, store } = setupSingleTask('main', 'good-parent');
    const receiverDir = join(dir, 'internal-task-runtime-v1', sha256('main'));

    // 1. External valid format-2 document referenced via symlink.
    const externalDir = makeTempDir('internal-external-ready-');
    const externalDocPath = join(externalDir, 'ext.json');
    const goodDoc = JSON.parse(readFileSync(parentDocPath(dir, 'main', 'good-parent'), 'utf8'));
    goodDoc.state.parentTaskId = 'symlink-parent';
    writeFileSync(externalDocPath, JSON.stringify(goodDoc));
    symlinkSync(externalDocPath, join(receiverDir, `${sha256('symlink-parent')}.json`));

    // 2. Dangling symlink.
    symlinkSync(join(dir, 'nope.json'), join(receiverDir, `${sha256('dangling-parent')}.json`));

    // 3. Beyond the hard 64 MiB recovery-read ceiling, isolate the entry.
    const hugeParentPath = join(receiverDir, `${sha256('huge-parent')}.json`);
    writeFileSync(hugeParentPath, ' '.repeat(64 * 1024 * 1024 + 64));

    // 4. POSIX FIFO named pipe (if mkfifo is available) must never block event loop.
    if (process.platform !== 'win32') {
      const fifoPath = join(receiverDir, `${sha256('fifo-parent')}.json`);
      const mkfifo = spawnSync('mkfifo', [fifoPath]);
      if (mkfifo.status === 0) {
        expect(() => store.snapshot('fifo-parent')).toThrow(/non-regular/i);
      }
    }

    expect(() => store.snapshot('huge-parent')).toThrow(/maximum size/i);
    const ready = store.listReadyParents();
    expect(ready.map(entry => entry.parentTaskId)).toEqual(['good-parent']);
  });
});

describe('write ceilings and legacy recovery reads', () => {
  it('rejects an oversized mutation before rename and preserves the last readable document and readiness', () => {
    const { dir, store } = setupSingleTask();
    const docPath = parentDocPath(dir, 'main', 'parent-1');
    const result = (output: string) => ({ outcome: 'completed' as const, evidence: ['receipt'], output, sideEffect: 'none' as const });
    expect(store.acceptReport(makeEnvelope({
      eventId: 'large-but-writable',
      payload: result('x'.repeat(7 * 1024 * 1024)),
    }), 'a'.repeat(64))).toBe('processed');
    const before = readFileSync(docPath, 'utf8');
    expect(Buffer.byteLength(before, 'utf8')).toBeLessThan(16 * 1024 * 1024);

    expect(() => store.acceptReport(makeEnvelope({
      eventId: 'cumulative-growth-rejected',
      payload: result('y'.repeat(2 * 1024 * 1024)),
      seq: 2,
    }), 'b'.repeat(64))).toThrow(/mutation rejected and previous document preserved/);

    expect(readFileSync(docPath, 'utf8')).toBe(before);
    expect(store.snapshot('parent-1')?.tasks['task-a']?.status).toBe('completed');
    expect(store.listReadyParents().map(entry => entry.parentTaskId)).toContain('parent-1');
  });

  it('persists delivery and watchdog records inside the lifecycle band without reopening ordinary dispatch', () => {
    const { dir, store } = setupSingleTask();
    const docPath = parentDocPath(dir, 'main', 'parent-1');
    const offer = store.pendingActions('parent-1').find(action => action.kind === 'offer')!;
    store.markDispatchStarted('parent-1', offer.id);
    store.markOfferAttempted('parent-1', offer.id);

    const document = JSON.parse(readFileSync(docPath, 'utf8'));
    const withEmptyPadding = JSON.stringify({ ...document, lifecyclePadding: '' });
    const targetBytes = 16 * 1024 * 1024 - 16;
    document.lifecyclePadding = 'x'.repeat(targetBytes - Buffer.byteLength(withEmptyPadding, 'utf8'));
    writeFileSync(docPath, JSON.stringify(document), 'utf8');
    expect(Buffer.byteLength(readFileSync(docPath, 'utf8'))).toBe(targetBytes);

    store.markActionDelivered('parent-1', offer.id);
    const deliveredBytes = Buffer.byteLength(readFileSync(docPath, 'utf8'));
    expect(deliveredBytes).toBeGreaterThan(16 * 1024 * 1024);
    expect(deliveredBytes).toBeLessThan(17 * 1024 * 1024);
    expect(store.pendingOutboxActions('parent-1')).toEqual([]);
    const deadline = store.nextMaintenanceAt('parent-1', 10_000, 1_000)!;
    expect(deadline).toBeGreaterThan(10_000);
    expect(() => store.pendingActions('parent-1')).toThrow(/read-only recovery required/);

    expect(store.expireExecutions('parent-1', deadline, 1_000)).toBe(1);
    const watchdogCancel = store.pendingOutboxActions('parent-1').find(action => action.kind === 'cancel');
    expect(watchdogCancel).toBeDefined();
    expect(store.nextMaintenanceAt('parent-1', deadline, 1_000)).toBe(deadline);
    store.markActionDelivered('parent-1', watchdogCancel!.id);
    expect(store.pendingOutboxActions('parent-1')).toEqual([]);
    expect(store.nextMaintenanceAt('parent-1', deadline, 1_000)).toBeUndefined();
    expect(store.inspectSnapshot('parent-1')?.tasks['task-a']?.status).toBe('failed');
    expect(Buffer.byteLength(readFileSync(docPath, 'utf8'))).toBeLessThan(17 * 1024 * 1024);
  });

  it('allows bounded inspection of a legacy recovery-band document but blocks dispatch and mutations', () => {
    const { dir, store } = setupSingleTask();
    const docPath = parentDocPath(dir, 'main', 'parent-1');
    const legacy = JSON.parse(readFileSync(docPath, 'utf8'));
    legacy.executions['["task-a",1,1]'].facts.push({
      eventKey: 'legacy-large-fact', fingerprint: 'a'.repeat(64), digest: 'b'.repeat(64), outcome: 'completed',
      result: { evidence: ['legacy receipt'], output: 'x'.repeat(17 * 1024 * 1024), sideEffect: 'none' },
    });
    writeFileSync(docPath, JSON.stringify(legacy), 'utf8');
    const preserved = readFileSync(docPath, 'utf8');
    expect(Buffer.byteLength(preserved, 'utf8')).toBeGreaterThan(16 * 1024 * 1024);
    expect(Buffer.byteLength(preserved, 'utf8')).toBeLessThan(64 * 1024 * 1024);

    const restarted = new InternalTaskRuntimeStore(dir, 'main');
    expect(() => restarted.snapshot('parent-1')).toThrow(/read-only recovery required/);
    expect(() => restarted.executionFacts('parent-1')).toThrow(/read-only recovery required/);
    expect(restarted.inspectSnapshot('parent-1')?.tasks['task-a']?.status).toBe('offered');
    expect(restarted.inspectExecutionFacts('parent-1')[0]?.facts).toHaveLength(1);
    expect(restarted.readyEpoch('parent-1')).toBeGreaterThan(0);
    expect(restarted.listReadyParents().map(entry => entry.parentTaskId)).toContain('parent-1');
    expect(() => restarted.pendingActions('parent-1')).toThrow(/read-only recovery required/);
    expect(() => restarted.nextMaintenanceAt('parent-1')).toThrow(/read-only recovery required/);
    expect(() => restarted.transition({ kind: 'park', eventId: 'park-recovery', parentTaskId: 'parent-1', planRevision: 1 })).toThrow(/read-only recovery required/);
    expect(() => restarted.acceptReport(makeEnvelope({ eventId: 'new-recovery-report' }), 'c'.repeat(64))).toThrow(/mutation rejected and previous document preserved/);
    expect(readFileSync(docPath, 'utf8')).toBe(preserved);
    expect(store.listReadyParents().map(entry => entry.parentTaskId)).toContain('parent-1');
  });

  it('rejects an oversized prospective claim in both check and reserve paths without replacing the barrier', () => {
    const { dir, store, contract } = setupSingleTask();
    const offer1 = store.pendingActions('parent-1').find(action => action.kind === 'offer')!;
    store.claimOperation(offer1);
    expect(store.acceptReport(makeEnvelope({
      eventId: 'settle-revision-1',
      payload: { outcome: 'completed', evidence: ['no effect'], output: 'done', sideEffect: 'none' },
    }), 'd'.repeat(64))).toBe('processed');
    store.transition({
      kind: 'plan', eventId: 'plan-2', parentTaskId: 'parent-1', planRevision: 2,
      tasks: [{ ...contract, inputDigest: 'input-digest-2' }],
    });
    const offer2 = store.pendingActions('parent-1').find(action => action.kind === 'offer')!;

    const barrierPath = operationClaimPath(dir, 'main', contract.operationId);
    const authority = JSON.parse(readFileSync(barrierPath, 'utf8'));
    const oldClaim = authority.claims[0];
    const repetitions = Math.ceil((2 * 1024 * 1024) / Buffer.byteLength(JSON.stringify(oldClaim), 'utf8')) + 1;
    writeFileSync(barrierPath, JSON.stringify({
      format: 1, operationId: contract.operationId,
      claims: Array.from({ length: repetitions }, () => oldClaim),
    }), 'utf8');
    const preserved = readFileSync(barrierPath, 'utf8');
    expect(Buffer.byteLength(preserved, 'utf8')).toBeGreaterThan(2 * 1024 * 1024);
    expect(Buffer.byteLength(preserved, 'utf8')).toBeLessThan(8 * 1024 * 1024);

    expect(() => store.checkOperationClaim(offer2)).toThrow(/claim rejected and previous barrier preserved/);
    expect(() => store.claimOperation(offer2)).toThrow(/claim rejected and previous barrier preserved/);
    expect(readFileSync(barrierPath, 'utf8')).toBe(preserved);
  });
});

describe('corrupt document validation, zero-reset prevention, and prototype isolation', () => {
  it.each([
    ['executions', []],
    ['executions', true],
    ['executions', 1],
    ['executions', 'bad'],
    ['operations', []],
    ['operations', 'bad'],
    ['inbound', []],
    ['inbound', 42],
    ['observations', []],
    ['observations', true],
    ['eventExecutions', []],
    ['eventExecutions', 'corrupt'],
    ['unattributedConflicts', []],
    ['state.tasks', []],
    ['state.tasks', 'bad'],
  ] as const)('rejects non-plain-object ledger field %s=%j without silently clearing or overwriting it', (fieldPath, badValue) => {
    const { dir, store } = setupSingleTask();
    const docPath = parentDocPath(dir, 'main', 'parent-1');
    const doc = JSON.parse(readFileSync(docPath, 'utf8'));
    if (fieldPath === 'state.tasks') {
      doc.state.tasks = badValue;
    } else {
      doc[fieldPath] = badValue;
    }
    const tampered = JSON.stringify(doc);
    writeFileSync(docPath, tampered, 'utf8');

    expect(() => store.snapshot('parent-1')).toThrow('unsupported/corrupt internal task runtime; refusing authority reset');
    expect(() => store.transition({
      kind: 'park',
      eventId: 'park-corrupt',
      parentTaskId: 'parent-1',
      planRevision: 1,
    })).toThrow('unsupported/corrupt internal task runtime; refusing authority reset');
    // Must never silently wipe and persist an empty ledger.
    expect(readFileSync(docPath, 'utf8')).toBe(tampered);
  });

  it('rejects null/array top-level docs, negative version/readyEpoch, malformed outbox/resolutions, and broken cross-references', () => {
    const { dir, store } = setupSingleTask();
    const docPath = parentDocPath(dir, 'main', 'parent-1');
    const baseline = JSON.parse(readFileSync(docPath, 'utf8'));

    const corruptCases: unknown[] = [
      null,
      [],
      'corrupt',
      { ...structuredClone(baseline), readyEpoch: -1 },
      (() => { const d = structuredClone(baseline); d.state.version = -1; return d; })(),
      (() => { const d = structuredClone(baseline); d.outbox = [null]; return d; })(),
      (() => { const d = structuredClone(baseline); d.resolutions = [null]; return d; })(),
      // Dangling reference from operations -> missing execution.
      (() => { const d = structuredClone(baseline); d.operations['op:business:1'].executions.push('["missing",1,1]'); return d; })(),
      // Execution missing matching operation entry.
      (() => { const d = structuredClone(baseline); delete d.operations['op:business:1']; return d; })(),
      // Invalid operation status enum.
      (() => { const d = structuredClone(baseline); d.operations['op:business:1'].status = 'bogus'; return d; })(),
    ];

    for (const badDoc of corruptCases) {
      writeFileSync(docPath, JSON.stringify(badDoc), 'utf8');
      expect(() => store.snapshot('parent-1')).toThrow('unsupported/corrupt internal task runtime; refusing authority reset');
    }
  });

  it('handles __proto__ as both taskId and operationId across persistence and reload without prototype pollution', () => {
    const contract = makeContract({ taskId: '__proto__', operationId: '__proto__' });
    const { dir, store } = setupSingleTask('main', 'parent-proto', contract);
    const envelope = makeEnvelope({
      parentTaskId: 'parent-proto',
      taskId: '__proto__',
      payload: { outcome: 'completed', evidence: ['proof'], output: 'done', sideEffect: 'confirmed' },
    });
    const fp = 'c'.repeat(64);
    expect(store.acceptReport(envelope, fp)).toBe('processed');

    const restored = new InternalTaskRuntimeStore(dir, 'main');
    const snap = restored.snapshot('parent-proto')!;
    expect(Object.hasOwn(snap.tasks, '__proto__')).toBe(true);
    expect(snap.tasks['__proto__'].status).toBe('completed');
    expect(restored.executionFacts('parent-proto')).toHaveLength(1);
    expect(restored.executionFacts('parent-proto')[0].operationId).toBe('__proto__');
    expect(restored.acceptReport(envelope, fp)).toBe('duplicate');
    expect(({} as Record<string, unknown>).taskId).toBeUndefined();
  });

  it.each([
    'null',
    '{corrupt',
    JSON.stringify({ format: 1, operationId: 'op:business:1', claims: [null] }),
    JSON.stringify({ format: 1, operationId: 'op:business:1', claims: [{ parentTaskId: 'p', taskId: 'a', producerId: 'w', revision: 0, attempt: 1 }] }),
    JSON.stringify({ format: 1, operationId: 'op:business:1', claims: [{ parentTaskId: '', taskId: 'a', producerId: 'w', revision: 1, attempt: 1 }] }),
  ])('throws corrupt operation authority for malformed barrier payload %s', (badBarrier) => {
    const { dir, store, contract } = setupSingleTask();
    const offer = store.pendingActions('parent-1').find(a => a.kind === 'offer')!;
    store.claimOperation(offer);

    const barrierPath = operationClaimPath(dir, 'main', contract.operationId);
    writeFileSync(barrierPath, badBarrier, 'utf8');

    expect(() => store.checkOperationClaim(offer)).toThrow('corrupt operation authority');
    expect(() => store.claimOperation(offer)).toThrow('corrupt operation authority');
  });
});

describe('ledger and state-machine transaction consistency', () => {
  it('promotes operations to conflict on unattributedConflicts and prevents later none reports from downgrading them', () => {
    const taskA = makeContract({ taskId: 'task-a', operationId: 'op:a' });
    const taskB = makeContract({ taskId: 'task-b', operationId: 'op:b' });
    const dir = makeTempDir();
    const store = new InternalTaskRuntimeStore(dir, 'main');
    store.transition({
      kind: 'plan',
      eventId: 'plan-1',
      parentTaskId: 'parent-1',
      planRevision: 1,
      tasks: [taskA, taskB],
    });
    store.bindExecutionRoute('parent-1', 'task-a', 1, 1, { producerId: 'worker-1', chatId: 'chat-1', rootId: 'root-a' });
    store.bindExecutionRoute('parent-1', 'task-b', 1, 1, { producerId: 'worker-1', chatId: 'chat-1', rootId: 'root-b' });

    const progress = makeEnvelope({
      eventId: 'legacy-progress',
      kind: 'PROGRESS',
      taskId: 'task-a',
      executionRootId: 'root-a',
      payload: { message: 'running' },
    });
    expect(store.acceptReport(progress, 'a'.repeat(64))).toBe('processed');

    // Simulate legacy compact record lacking eventExecutions link.
    const docPath = parentDocPath(dir, 'main', 'parent-1');
    const legacyDoc = JSON.parse(readFileSync(docPath, 'utf8'));
    delete legacyDoc.eventExecutions;
    writeFileSync(docPath, JSON.stringify(legacyDoc), 'utf8');

    const conflictEnvelope = makeEnvelope({
      eventId: 'legacy-progress',
      kind: 'RESULT',
      parentTaskId: 'attacker-parent',
      taskId: 'fabricated-task',
      executionRootId: 'fabricated-root',
      payload: { outcome: 'completed', evidence: ['forged'], output: 'x', sideEffect: 'confirmed' },
    });
    expect(store.acceptReport(conflictEnvelope, 'b'.repeat(64), {
      originalEventKey: internalTaskEventKey(progress),
      originalParentTaskId: 'parent-1',
    })).toBe('processed');

    const afterFreeze = JSON.parse(readFileSync(docPath, 'utf8'));
    expect(afterFreeze.operations['op:a'].status).toBe('conflict');
    expect(afterFreeze.operations['op:b'].status).toBe('conflict');
    expect(afterFreeze.state.reconciledOperations).toEqual(expect.arrayContaining(['op:a', 'op:b']));

    // A subsequent ordinary failed/none report must NEVER downgrade operations['op:a'] back to 'none'.
    const lateNone = makeEnvelope({
      eventId: 'late-none-report',
      kind: 'RESULT',
      taskId: 'task-a',
      executionRootId: 'root-a',
      seq: 2,
      payload: { outcome: 'failed', evidence: ['no write occurred'], output: null, sideEffect: 'none' },
    });
    expect(store.acceptReport(lateNone, 'd'.repeat(64))).toBe('processed');

    const afterLateNone = JSON.parse(readFileSync(docPath, 'utf8'));
    expect(afterLateNone.operations['op:a'].status).toBe('conflict');
    expect(afterLateNone.operations['op:b'].status).toBe('conflict');
  });

  it('preserves conflict status monotonically on expireExecutions and advances cascaded downstream operations', () => {
    const taskA = makeContract({ taskId: 'task-a', operationId: 'op:a' });
    const taskB = makeContract({ taskId: 'task-b', operationId: 'op:b', dependencies: ['task-a'] });
    const dir = makeTempDir();
    const store = new InternalTaskRuntimeStore(dir, 'main');
    store.transition({
      kind: 'plan',
      eventId: 'plan-1',
      parentTaskId: 'parent-1',
      planRevision: 1,
      tasks: [taskA, taskB],
    });
    store.bindExecutionRoute('parent-1', 'task-a', 1, 1, { producerId: 'worker-1', chatId: 'chat-1', rootId: 'root-a' });
    const offerA = store.pendingActions('parent-1').find(a => a.kind === 'offer' && a.taskId === 'task-a')!;
    store.markActionDelivered('parent-1', offerA.id);

    // Mark op:a as already in highest-severity 'conflict' status before liveness expires.
    const docPath = parentDocPath(dir, 'main', 'parent-1');
    const doc = JSON.parse(readFileSync(docPath, 'utf8'));
    doc.operations['op:a'].status = 'conflict';
    writeFileSync(docPath, JSON.stringify(doc), 'utf8');

    const expired = store.expireExecutions('parent-1', Date.now() + 60_000, 1_000);
    expect(expired).toBe(1);

    const afterExpire = JSON.parse(readFileSync(docPath, 'utf8'));
    // Must not downgrade 'conflict' to 'unknown'.
    expect(afterExpire.operations['op:a'].status).toBe('conflict');
    // Downstream op:b cascaded into reconciledOperations must also have its ledger entry promoted to 'unknown'.
    expect(afterExpire.state.reconciledOperations).toEqual(expect.arrayContaining(['op:a', 'op:b']));
    expect(afterExpire.operations['op:b']).toEqual({ status: 'unknown', executions: [] });
  });

  it('does not rewrite a historical no-effect operation when an independent execution expires', () => {
    const taskA = makeContract({ taskId: 'task-a', operationId: 'op:a' });
    const taskB = makeContract({ taskId: 'task-b', operationId: 'op:b' });
    const dir = makeTempDir();
    const store = new InternalTaskRuntimeStore(dir, 'main');
    store.transition({
      kind: 'plan', eventId: 'plan-1', parentTaskId: 'parent-1', planRevision: 1,
      tasks: [taskA, taskB],
    });
    store.bindExecutionRoute('parent-1', 'task-a', 1, 1, { producerId: 'worker-1', chatId: 'chat-1', rootId: 'root-a' });
    store.bindExecutionRoute('parent-1', 'task-b', 1, 1, { producerId: 'worker-1', chatId: 'chat-1', rootId: 'root-b' });
    store.transition({
      kind: 'reconcile', eventId: 'reconcile-a', parentTaskId: 'parent-1', planRevision: 1,
      operationId: 'op:a', reason: 'manual intervention',
    });
    expect(store.acceptReport(makeEnvelope({
      eventId: 'late-a-none', executionRootId: 'root-a',
      payload: { outcome: 'failed', evidence: ['no write occurred'], output: null, sideEffect: 'none' },
    }), 'e'.repeat(64))).toBe('processed');
    const offerB = store.pendingActions('parent-1').find(action => action.kind === 'offer' && action.taskId === 'task-b')!;
    store.markActionDelivered('parent-1', offerB.id);

    const docPath = parentDocPath(dir, 'main', 'parent-1');
    const before = JSON.parse(readFileSync(docPath, 'utf8'));
    expect(before.operations['op:a'].status).toBe('none');
    expect(before.state.reconciledOperations).toEqual(['op:a']);

    expect(store.expireExecutions('parent-1', Date.now() + 60_000, 1_000)).toBe(1);
    const after = JSON.parse(readFileSync(docPath, 'utf8'));
    expect(after.operations['op:a'].status).toBe('none');
    expect(after.operations['op:b'].status).toBe('unknown');
    expect(after.state.tasks['task-a']).toEqual(before.state.tasks['task-a']);
    expect(after.executions['["task-a",1,1]'].facts).toEqual(before.executions['["task-a",1,1]'].facts);
  });
});

describe('resolveCompletedFact validation and single-snapshot maintenance consistency', () => {
  it('rejects resolveCompletedFact when dependency resultIdentity and dependencyResults are both undefined', () => {
    const taskA = makeContract({ taskId: 'task-a', operationId: 'op:a' });
    const taskB = makeContract({ taskId: 'task-b', operationId: 'op:b', dependencies: ['task-a'] });
    const dir = makeTempDir();
    const store = new InternalTaskRuntimeStore(dir, 'main');
    store.transition({
      kind: 'plan',
      eventId: 'plan-1',
      parentTaskId: 'parent-1',
      planRevision: 1,
      tasks: [taskA, taskB],
    });
    store.bindExecutionRoute('parent-1', 'task-a', 1, 1, { producerId: 'worker-1', chatId: 'chat-1', rootId: 'root-a' });
    expect(store.acceptReport(makeEnvelope({
      eventId: 'res-a',
      taskId: 'task-a',
      executionRootId: 'root-a',
      payload: { outcome: 'completed', evidence: ['a-ok'], output: 'val-a', sideEffect: 'none' },
    }), 'a'.repeat(64))).toBe('processed');

    store.bindExecutionRoute('parent-1', 'task-b', 1, 1, { producerId: 'worker-1', chatId: 'chat-1', rootId: 'root-b' });
    expect(store.acceptReport(makeEnvelope({
      eventId: 'res-b',
      taskId: 'task-b',
      executionRootId: 'root-b',
      payload: { outcome: 'completed', evidence: ['b-ok'], output: 'val-b', sideEffect: 'confirmed' },
    }), 'b'.repeat(64))).toBe('processed');

    // Trigger conflict on upstream task-a so task-a loses resultIdentity (becomes undefined).
    expect(store.acceptReport(makeEnvelope({
      eventId: 'res-a-conflict',
      taskId: 'task-a',
      executionRootId: 'root-a',
      seq: 2,
      payload: { outcome: 'completed', evidence: ['a-changed'], output: 'val-a-2', sideEffect: 'none' },
    }), 'c'.repeat(64))).toBe('processed');

    // Also clear task-b's dependencyResults to reproduce the undefined === undefined bypass shape.
    const docPath = parentDocPath(dir, 'main', 'parent-1');
    const doc = JSON.parse(readFileSync(docPath, 'utf8'));
    expect(doc.state.tasks['task-a'].resultIdentity).toBeUndefined();
    doc.state.tasks['task-b'].dependencyResults = {};
    writeFileSync(docPath, JSON.stringify(doc), 'utf8');

    const factB = store.executionFacts('parent-1').find(e => e.taskId === 'task-b')!.facts[0];
    const version = store.snapshot('parent-1')!.version;

    expect(() => store.resolveCompletedFact('parent-1', 'task-b', version, factB.digest, ['verified'], 'req-undef-bypass'))
      .toThrow('no reusable successful fact');
  });

  it('rejects resolveCompletedFact when operationId or producerId mismatches execution record, and accepts exact match', () => {
    const { dir, store } = setupSingleTask();
    expect(store.acceptReport(makeEnvelope({
      eventId: 'res-1',
      payload: { outcome: 'completed', evidence: ['receipt'], output: 'done', sideEffect: 'confirmed' },
    }), 'a'.repeat(64))).toBe('processed');

    const docPath = parentDocPath(dir, 'main', 'parent-1');
    const originalRaw = readFileSync(docPath, 'utf8');
    const fact = store.executionFacts('parent-1')[0].facts[0];
    const version = store.snapshot('parent-1')!.version;

    // 1. Mismatched producerId between task and execution.
    const badProducer = JSON.parse(originalRaw);
    badProducer.state.tasks['task-a'].producerId = 'worker-different';
    writeFileSync(docPath, JSON.stringify(badProducer), 'utf8');
    expect(() => store.resolveCompletedFact('parent-1', 'task-a', version, fact.digest, ['verified'], 'req-prod'))
      .toThrow('no reusable successful fact');

    // 2. Mismatched operationId between task and execution.
    const badOp = JSON.parse(originalRaw);
    badOp.state.tasks['task-a'].operationId = 'op:different';
    writeFileSync(docPath, JSON.stringify(badOp), 'utf8');
    expect(() => store.resolveCompletedFact('parent-1', 'task-a', version, fact.digest, ['verified'], 'req-op'))
      .toThrow('no reusable successful fact');

    // 3. Restore exact matching tuple and verify legitimate resolution succeeds.
    writeFileSync(docPath, originalRaw, 'utf8');
    const resolved = store.resolveCompletedFact('parent-1', 'task-a', version, fact.digest, ['verified'], 'req-ok');
    expect(resolved.tasks['task-a'].status).toBe('completed');
    expect(resolved.tasks['task-a'].resultIdentity).toMatch(/^[a-f0-9]{64}$/);
  });

  it('computes nextMaintenanceAt and guards dispatch/offer preparation from a consistent document snapshot', () => {
    const { store } = setupSingleTask();
    const offer = store.pendingActions('parent-1').find(a => a.kind === 'offer')!;

    // Pending offer => immediate maintenance due at `now`.
    expect(store.nextMaintenanceAt('parent-1', 10_000, 5_000)).toBe(10_000);

    // Valid pending offer allows dispatch preparation and offer attempt marking.
    store.markDispatchStarted('parent-1', offer.id);
    store.markOfferAttempted('parent-1', offer.id);
    store.markActionDelivered('parent-1', offer.id);

    // Once delivered, marking dispatch/offer again must fail as stale, and maintenance moves to idle deadline.
    expect(() => store.markDispatchStarted('parent-1', offer.id)).toThrow('stale dispatch preparation');
    expect(() => store.markOfferAttempted('parent-1', offer.id)).toThrow('stale offer attempt');
    const deadline = store.nextMaintenanceAt('parent-1', 10_000, 5_000);
    expect(typeof deadline).toBe('number');
    expect(deadline!).toBeGreaterThan(10_000);

    // Cancelling parent emits a pending cancel action, so nextMaintenanceAt returns now again until delivered.
    store.transition({ kind: 'cancel', eventId: 'cancel-1', parentTaskId: 'parent-1', planRevision: 1 });
    expect(store.nextMaintenanceAt('parent-1', 20_000, 5_000)).toBe(20_000);
    for (const action of store.pendingActions('parent-1')) {
      store.markActionDelivered('parent-1', action.id);
    }
    expect(store.nextMaintenanceAt('parent-1', 20_000, 5_000)).toBeUndefined();
  });
});
