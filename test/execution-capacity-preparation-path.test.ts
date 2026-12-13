import './helpers/require-fenced-data-dir.js';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { prepareExecutionCapacityRequest, readExecutionCapacityPreparation } from '../src/workflows/v3/execution-capacity-preparation.js';
import { pendingExecutionCapacityRollbacks, publishExecutionCapacityRollback, readExecutionCapacityRollback } from '../src/workflows/v3/execution-capacity-rollback.js';
import type { ExecutionCapacityGrant, ExecutionCapacityPreparation } from '../src/workflows/v3/runtime-host-contract.js';

let root: string;
beforeEach(() => { root = realpathSync(mkdtempSync(join(tmpdir(), 'capacity-preparation-path-'))); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function fixture(useAlias = true) {
  const physical = join(root, 'physical');
  const alias = join(root, 'alias');
  mkdirSync(physical);
  symlinkSync(physical, alias, 'dir');
  const prepared = prepareExecutionCapacityRequest({ receiverBot: 'capacity_path', runId: 'path-run',
    attemptId: 'work#001/attempts/001', attemptDir: useAlias ? alias : physical,
    input: 'original unexecuted input', snapshot: { attachment: '/fixture/original.png' } });
  const binding = { runId: prepared.subject.runId!, attemptId: prepared.subject.attemptId!, attemptDir: physical };
  const grant: ExecutionCapacityGrant = { receiverBot: prepared.subject.receiverBot, subjectId: prepared.subject.subjectId,
    requestId: prepared.requestId, token: 'original-path-token', ownerEpoch: 'original-path-owner' };
  const file = join(physical, 'execution-capacity-request.json');
  return { physical, alias, prepared, binding, grant, file };
}

describe('execution capacity preparation physical directory identity', () => {
  it('reads and rolls back an existing alias receipt without rewriting its bytes or original binding', () => {
    const f = fixture();
    const original = readFileSync(f.file, 'utf8');
    expect(f.prepared.subject.attemptDir).toBe(f.alias);
    expect(JSON.parse(f.grant.subjectId)[4]).toBe(f.physical);
    expect(readExecutionCapacityPreparation(f.binding)).toEqual(f.prepared);
    expect(readExecutionCapacityPreparation({ ...f.binding, attemptDir: f.alias })).toEqual(f.prepared);
    const pending = publishExecutionCapacityRollback(f.grant, 'lease_proven_absent');
    expect(pending).toMatchObject({ binding: f.binding, grant: f.grant, status: 'pending' });
    expect(readExecutionCapacityRollback(f.grant)).toEqual(pending);
    expect(pendingExecutionCapacityRollbacks(f.prepared)).toEqual([pending]);
    publishExecutionCapacityRollback(f.grant, 'lease_proven_absent', 'released');
    expect(readExecutionCapacityRollback(f.grant)?.status).toBe('released');
    expect(pendingExecutionCapacityRollbacks(f.prepared)).toEqual([]);
    expect(readFileSync(f.file, 'utf8')).toBe(original);
  });

  it('reads a canonical receipt through an alias for the same directory', () => {
    const f = fixture(false);
    expect(readExecutionCapacityPreparation({ ...f.binding, attemptDir: f.alias })).toEqual(f.prepared);
  });

  it('rejects identical receipt bytes copied into a different physical directory', () => {
    const f = fixture();
    const other = join(root, 'other'); mkdirSync(other);
    copyFileSync(f.file, join(other, 'execution-capacity-request.json'));
    expect(() => readExecutionCapacityPreparation({ ...f.binding, attemptDir: other })).toThrow('identity mismatch');
  });

  it('rejects a stored directory that differs from the binding even when the encoded subject still matches', () => {
    const f = fixture();
    const other = join(root, 'other'); mkdirSync(other);
    const changed = structuredClone(f.prepared); changed.subject.attemptDir = other;
    writeFileSync(f.file, JSON.stringify(changed));
    expect(() => readExecutionCapacityPreparation(f.binding)).toThrow('identity mismatch');
  });

  it('rejects a retargeted alias through both the original physical path and the new alias target', () => {
    const f = fixture();
    const other = join(root, 'other'); mkdirSync(other);
    copyFileSync(f.file, join(other, 'execution-capacity-request.json'));
    unlinkSync(f.alias); symlinkSync(other, f.alias, 'dir');
    expect(() => readExecutionCapacityPreparation(f.binding)).toThrow('identity mismatch');
    expect(() => readExecutionCapacityPreparation({ ...f.binding, attemptDir: f.alias })).toThrow('identity mismatch');
    expect(() => publishExecutionCapacityRollback(f.grant, 'must_not_release')).toThrow('identity mismatch');
  });

  const identityChanges: Array<[string, (p: ExecutionCapacityPreparation) => void]> = [
    ['runId', p => { p.subject.runId = 'different-run'; }],
    ['attemptId', p => { p.subject.attemptId = 'work#001/attempts/002'; }],
    ['receiverBot', p => { p.subject.receiverBot = 'different_receiver'; }],
    ['subjectId', p => { p.subject.subjectId = 'different-subject'; }],
    ['requestId', p => { p.requestId = 'different-request'; }],
  ];
  for (const [field, mutate] of identityChanges) {
    it(`still rejects a changed ${field} when both paths refer to the same physical directory`, () => {
      const f = fixture(); const changed = structuredClone(f.prepared); mutate(changed);
      writeFileSync(f.file, JSON.stringify(changed));
      expect(() => readExecutionCapacityPreparation(f.binding)).toThrow('identity mismatch');
    });
  }
});
